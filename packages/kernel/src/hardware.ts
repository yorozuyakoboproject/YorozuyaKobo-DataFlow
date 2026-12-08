import {
  ArrayBufferPool,
  ColumnarChannelRing,
  createDualTrackByteRing,
  isSharedArrayBufferAvailable,
  type BackpressurePolicy,
  type ByteRingReader,
  type ByteRingWriter,
  type ChannelRingHandle,
  type GpuService,
  type MemoryService,
  type SharedGpuViewport,
  type WasmService,
  type WebGpuCanvasContextLike,
  type WebGpuDeviceLike,
  type WorkerHandle,
  type WorkerService,
} from '@workbench/sdk';

export class KernelMemoryService implements MemoryService {
  private readonly pool = new ArrayBufferPool(24);
  private readonly sabSizes = new Map<SharedArrayBuffer, number>();
  private _sabAllocatedBytes = 0;

  get sharedMemorySupported(): boolean {
    return isSharedArrayBufferAvailable();
  }

  get sabAllocatedBytes(): number {
    return this._sabAllocatedBytes;
  }

  get bufferPoolHitRatio(): number {
    return this.pool.hitRatio;
  }

  private trackSab(buffer: SharedArrayBuffer, byteLength: number): void {
    if (!this.sabSizes.has(buffer)) {
      this.sabSizes.set(buffer, byteLength);
      this._sabAllocatedBytes += byteLength;
    }
  }

  releaseShared(buffer: SharedArrayBuffer): void {
    const size = this.sabSizes.get(buffer);
    if (size !== undefined) {
      this.sabSizes.delete(buffer);
      this._sabAllocatedBytes = Math.max(0, this._sabAllocatedBytes - size);
    }
  }

  createByteRing(
    capacityBytes: number,
    policy: BackpressurePolicy = 'ring-overwrite',
  ): { writer: ByteRingWriter; createReader(): ByteRingReader; dispose(): void } {
    const ring = createDualTrackByteRing(capacityBytes, policy);
    const desc = ring.writer.getDescriptor();
    const sab = desc.kind === 'shared-byte-ring' ? desc.buffer : undefined;
    if (sab) {
      this.trackSab(sab, sab.byteLength);
    }
    let disposed = false;
    return {
      writer: ring.writer,
      createReader: ring.createReader,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (sab) this.releaseShared(sab);
        ring.dispose();
      },
    };
  }

  createChannelRing(channelIds: readonly string[], sampleCapacity: number): ChannelRingHandle {
    return new ColumnarChannelRing(channelIds, sampleCapacity);
  }

  acquireBuffer(byteLength: number): ArrayBuffer {
    return this.pool.acquire(byteLength);
  }

  releaseBuffer(buffer: ArrayBuffer): void {
    this.pool.release(buffer);
  }

  allocShared(byteLength: number): SharedArrayBuffer | null {
    if (!this.sharedMemorySupported) return null;
    const sab = new SharedArrayBuffer(byteLength);
    this.trackSab(sab, byteLength);
    return sab;
  }
}

export class KernelWasmService implements WasmService {
  private readonly moduleCache = new Map<string, Promise<WebAssembly.Module>>();

  async load(
    source: string | URL | ArrayBuffer | Uint8Array,
    imports: WebAssembly.Imports = {},
    options?: { sharedMemory?: WebAssembly.Memory; cacheKey?: string },
  ): Promise<WebAssembly.WebAssemblyInstantiatedSource> {
    const mergedImports: WebAssembly.Imports = options?.sharedMemory
      ? {
          ...imports,
          env: {
            memory: options.sharedMemory,
            ...(imports.env as Record<string, WebAssembly.ImportValue> | undefined),
          },
        }
      : imports;

    const key = options?.cacheKey ?? (typeof source === 'string' ? source : source instanceof URL ? source.href : undefined);

    if (key && this.moduleCache.has(key)) {
      const mod = await this.moduleCache.get(key)!;
      const instance = await WebAssembly.instantiate(mod, mergedImports);
      return { module: mod, instance };
    }

    let modulePromise: Promise<WebAssembly.Module>;
    if (typeof source === 'string' || source instanceof URL) {
      const url = source.toString();
      modulePromise = (async () => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Failed to fetch Wasm module: ${url} (${response.status})`);
        if (typeof WebAssembly.compileStreaming === 'function') {
          try {
            return await WebAssembly.compileStreaming(response.clone());
          } catch {
            // Fallback when server lacks application/wasm MIME type.
          }
        }
        return WebAssembly.compile(await response.arrayBuffer());
      })();
    } else {
      const bytes = source instanceof Uint8Array
        ? new Uint8Array(source)
        : new Uint8Array(source);
      modulePromise = WebAssembly.compile(bytes);
    }

    if (key) this.moduleCache.set(key, modulePromise);
    const mod = await modulePromise;
    const instance = await WebAssembly.instantiate(mod, mergedImports);
    return { module: mod, instance };
  }
}

export class KernelGpuService implements GpuService {
  private activeWebGL = 0;
  private activeWebGPU = 0;
  private sharedGpuDevicePromise: Promise<WebGpuDeviceLike | null> | null = null;
  private readonly maxRecommended = 8;

  get capabilities() {
    const hasDoc = typeof document !== 'undefined';
    let webgl2 = false;
    if (hasDoc) {
      try {
        const probe = document.createElement('canvas');
        webgl2 = Boolean(probe.getContext('webgl2'));
      } catch {
        webgl2 = false;
      }
    }
    const webgpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
    const offscreenCanvas = typeof OffscreenCanvas !== 'undefined';
    return {
      webgl2,
      webgpu,
      offscreenCanvas,
      maxRecommendedContexts: this.maxRecommended,
      activeContexts: this.activeWebGL + this.activeWebGPU,
    };
  }

  get activeWebGLContexts(): number {
    return this.activeWebGL;
  }

  get activeWebGPUViewports(): number {
    return this.activeWebGPU;
  }

  async getWebGpuDevice(): Promise<WebGpuDeviceLike | null> {
    if (typeof navigator === 'undefined' || !('gpu' in navigator)) return null;
    if (!this.sharedGpuDevicePromise) {
      this.sharedGpuDevicePromise = (async () => {
        try {
          const gpu = (navigator as Navigator & {
            gpu: { requestAdapter(opts?: Record<string, unknown>): Promise<{ requestDevice(): Promise<WebGpuDeviceLike> } | null> };
          }).gpu;
          const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
          return adapter ? await adapter.requestDevice() : null;
        } catch {
          return null;
        }
      })();
    }
    return this.sharedGpuDevicePromise;
  }

  async acquireSharedViewport(
    canvas: HTMLCanvasElement,
    kind: 'webgl2' | 'webgpu',
  ): Promise<SharedGpuViewport> {
    if (kind === 'webgpu') {
      const device = await this.getWebGpuDevice();
      const ctx = device ? (canvas.getContext('webgpu') as unknown as WebGpuCanvasContextLike | null) : null;
      if (ctx) this.activeWebGPU += 1;
      let disposed = false;
      return {
        kind: 'webgpu',
        canvas,
        context: ctx,
        dispose: () => {
          if (disposed) return;
          disposed = true;
          if (ctx) this.activeWebGPU = Math.max(0, this.activeWebGPU - 1);
        },
      };
    }

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      desynchronized: true,
      powerPreference: 'high-performance',
    });
    if (gl) this.activeWebGL += 1;
    let disposed = false;
    return {
      kind: 'webgl2',
      canvas,
      context: gl,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        if (gl) this.activeWebGL = Math.max(0, this.activeWebGL - 1);
      },
    };
  }
}

export class KernelWorkerService implements WorkerService {
  private seq = 0;
  private readonly activeWorkers = new Set<Worker>();

  spawnFromUrl(url: string, options?: { name?: string }): WorkerHandle {
    if (typeof Worker === 'undefined') {
      throw new Error('Web Worker is not available in this environment.');
    }
    const id = `worker-${++this.seq}`;
    const worker = new Worker(url, { type: 'module', name: options?.name ?? id });
    const channel = new MessageChannel();
    const errorListeners = new Set<(error: Error) => void>();

    const notifyError = (err: Error) => {
      for (const listener of errorListeners) {
        try { listener(err); } catch { /* ignore */ }
      }
    };
    const onWorkerError = (ev: ErrorEvent) => {
      notifyError(ev.error instanceof Error ? ev.error : new Error(ev.message || `Worker ${id} crashed`));
    };
    const onMessageError = () => {
      notifyError(new Error(`Worker ${id} message deserialization error`));
    };
    worker.addEventListener('error', onWorkerError);
    worker.addEventListener('messageerror', onMessageError);
    channel.port1.onmessageerror = onMessageError;

    worker.postMessage({ type: '__wb_init_port__', port: channel.port2 }, [channel.port2]);
    this.activeWorkers.add(worker);
    return {
      id,
      port: channel.port1,
      onError: (listener) => {
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      },
      terminate: () => {
        worker.removeEventListener('error', onWorkerError);
        worker.removeEventListener('messageerror', onMessageError);
        errorListeners.clear();
        channel.port1.close();
        worker.terminate();
        this.activeWorkers.delete(worker);
      },
    };
  }

  spawnFromCode(code: string, options?: { name?: string }): WorkerHandle {
    const blob = new Blob([code], { type: 'text/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    const handle = this.spawnFromUrl(blobUrl, options);
    return {
      id: handle.id,
      port: handle.port,
      onError: handle.onError,
      terminate: () => {
        handle.terminate();
        URL.revokeObjectURL(blobUrl);
      },
    };
  }

  disposeAll(): void {
    for (const worker of this.activeWorkers) {
      worker.terminate();
    }
    this.activeWorkers.clear();
  }
}
