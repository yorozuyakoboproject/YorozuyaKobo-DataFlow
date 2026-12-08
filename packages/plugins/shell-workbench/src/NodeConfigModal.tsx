import { createEffect, createMemo, onCleanup, onMount, Show, untrack as solidUntrack } from 'solid-js';
import { createSignal as createSdkSignal, untrack as sdkUntrack, type Disposable, type PluginContext } from '@workbench/sdk';
import { useI18n, useSdkSignal } from '@workbench/ui-solid';

function NodeConfigDrawerContent(props: {
  ctx: PluginContext;
  nodeId: string;
  onOpenDocs: () => void;
}) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const nodeDefs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const { tx, tOr, label } = useI18n(props.ctx);

  const node = createMemo(() => graph().nodes.find((n) => n.id === props.nodeId) ?? null);
  const def = createMemo(() => {
    const n = node();
    return n ? nodeDefs().find((d) => d.type === n.type) ?? null : null;
  });

  let panelHost: HTMLDivElement | undefined;
  let panelDispose: Disposable | null = null;
  let mountedNodeId: string | null = null;
  let mountedFn: unknown = null;

  createEffect(() => {
    const nodeId = props.nodeId;
    const mountFn = def()?.mountConfigPanel;
    if (!panelHost || !nodeId || !mountFn) return;
    if (mountedNodeId === nodeId && mountedFn === mountFn) return;

    if (panelDispose) {
      panelDispose();
      panelDispose = null;
    }
    mountedNodeId = nodeId;
    mountedFn = mountFn;
    panelHost.replaceChildren();

    const initialNode = solidUntrack(node);
    const configSig =
      props.ctx.flow.getNodeConfigSignal(nodeId) ??
      createSdkSignal<Record<string, unknown>>({ ...(initialNode?.config ?? {}) });
    const statusSig =
      props.ctx.flow.getNodeStatus(nodeId) ??
      createSdkSignal(initialNode?.status ?? { state: 'idle' as const });

    const res = solidUntrack(() =>
      sdkUntrack(() =>
        mountFn(panelHost!, {
          nodeId,
          config: configSig,
          status: statusSig,
          updateConfig: (patch) => props.ctx.flow.updateNodeConfig(nodeId, patch as Record<string, unknown>),
          invoke: (action, payload) => props.ctx.flow.invokeNode(nodeId, action, payload),
          ctx: props.ctx,
        }),
      ),
    );
    panelDispose = typeof res === 'function' ? res : null;
  });

  onCleanup(() => {
    if (panelDispose) {
      panelDispose();
      panelDispose = null;
    }
    mountedNodeId = null;
    mountedFn = null;
  });

  return (
    <div
      class="wb-doc-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${label(node()?.title)} ${tx('参数配置', 'Settings')}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.ctx.ui.closeNodeConfig();
      }}
    >
      <article class="wb-doc-drawer wb-panel">
        <header class="wb-doc-header">
          <div class="wb-doc-title-group">
            <div class="wb-plugin-title-row">
              <h2>⚙ {label(node()?.title)}</h2>
              <Show when={node()?.autoCreated}>
                <span class="wb-badge is-ext">{tx('托管', 'Managed')}</span>
              </Show>
              <span class="wb-badge wb-mono">{def()?.type}</span>
            </div>
            <div class="wb-muted">
              {def()?.description
                ? tOr(`nodeDesc.${def()!.type}`, def()!.description!)
                : tx('实时修改参数并自动持久化', 'Edit settings live with automatic persistence')}
            </div>
          </div>
          <div class="wb-card-actions">
            <button
              type="button"
              class="wb-btn-ghost"
              title={tx('查看该协议/节点插件说明', 'View plugin documentation for this node')}
              onClick={props.onOpenDocs}
            >
              {tx('? 说明', '? Docs')}
            </button>
            <button
              type="button"
              class="wb-btn-ghost"
              aria-label={tx('关闭节点配置', 'Close node settings')}
              onClick={() => props.ctx.ui.closeNodeConfig()}
            >
              {tx('完成 (ESC)', 'Done (ESC)')}
            </button>
          </div>
        </header>

        <div class="wb-doc-body">
          <div ref={panelHost} class="wb-node-cfg-host" />
        </div>
      </article>
    </div>
  );
}

export function NodeConfigModal(props: { ctx: PluginContext }) {
  const activeNodeId = useSdkSignal(props.ctx.ui.activeNodeConfigId);
  const graph = useSdkSignal(props.ctx.flow.graph);
  const nodeDefs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const { tx, tOr, label } = useI18n(props.ctx);

  const activeNode = createMemo(() => {
    const id = activeNodeId();
    if (!id) return null;
    return graph().nodes.find((n) => n.id === id) ?? null;
  });

  const activeDef = createMemo(() => {
    const node = activeNode();
    if (!node) return null;
    return nodeDefs().find((d) => d.type === node.type) ?? null;
  });

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeNodeId()) {
        props.ctx.ui.closeNodeConfig();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  const openOwnerDocs = () => {
    const def = activeDef();
    if (!def) return;
    const owner = props.ctx.plugins.findOwnerPluginId('node', def.type);
    if (owner) props.ctx.ui.openPluginDocs(owner);
  };

  return (
    <Show when={Boolean(activeNode() && activeDef()?.mountConfigPanel)}>
      <NodeConfigDrawerContent
        ctx={props.ctx}
        nodeId={activeNodeId()!}
        onOpenDocs={openOwnerDocs}
      />
    </Show>
  );
}
