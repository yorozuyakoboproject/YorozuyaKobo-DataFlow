import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack as solidUntrack } from 'solid-js';
import {
  createSignal as createSdkSignal,
  untrack as sdkUntrack,
  type Disposable,
  type PluginContext,
  type SlotContribution,
  type TransportCardSlotPayload,
  type ViewContribution,
  type ViewMountProps,
} from '@workbench/sdk';
import { StableSelect, useI18n, useSdkSignal } from '@workbench/ui-solid';
import { NodeConfigModal } from './NodeConfigModal.js';
import { NodeRoutingModal, summarizeNodeConnections } from './NodeRoutingModal.js';
import { PluginDocsModal } from './PluginDocsModal.js';

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function SlotOutlet<TPayload = unknown>(props: {
  name: string;
  ctx: PluginContext;
  class?: string;
  payload?: TPayload;
}) {
  const slots = useSdkSignal(props.ctx.ui.getSlots(props.name));
  const shells = useSdkSignal(props.ctx.ui.shells);
  const activeShellId = useSdkSignal(props.ctx.ui.activeShellId);
  const isDeclaredSlot = createMemo(() => {
    const active = shells().find((s) => s.id === activeShellId()) ?? shells()[0];
    if (!active || active.declaredSlots.length === 0) return true;
    return active.declaredSlots.includes(props.name);
  });
  const matchedIds = createMemo(
    () => {
      if (!isDeclaredSlot()) return [];
      return slots()
        .filter((s) => {
          if (!s.when) return true;
          try {
            return Boolean(s.when(props.payload, props.ctx));
          } catch {
            return false;
          }
        })
        .map((s) => s.id);
    },
    [],
    { equals: sameStringArray },
  );
  const getContrib = (id: string) => slots().find((s) => s.id === id);

  return (
    <Show when={matchedIds().length > 0}>
      <div class={`wb-slot-outlet ${props.class ?? ''}`} data-slot={props.name}>
        <For each={matchedIds()}>
          {(id) => {
            const contrib = getContrib(id);
            return contrib ? <SlotItem contrib={contrib} ctx={props.ctx} payload={props.payload} /> : null;
          }}
        </For>
      </div>
    </Show>
  );
}

function SlotItem<TPayload = unknown>(props: {
  contrib: SlotContribution<TPayload>;
  ctx: PluginContext;
  payload?: TPayload;
}) {
  let hostEl: HTMLDivElement | undefined;
  let mountedContrib: SlotContribution<TPayload> | null = null;
  let cleanup: Disposable | null = null;

  createEffect(() => {
    const contrib = props.contrib;
    if (!hostEl || mountedContrib === contrib) return;
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
    mountedContrib = contrib;
    hostEl.replaceChildren();
    const initialPayload = solidUntrack(() => props.payload);
    try {
      const dispose = solidUntrack(() =>
        sdkUntrack(() => contrib.mount(hostEl!, { ctx: props.ctx, payload: initialPayload })),
      );
      cleanup = typeof dispose === 'function' ? dispose : null;
    } catch (err) {
      console.error(`[SlotOutlet] Plugin slot "${contrib.id}" mount failed:`, err);
      const errBox = document.createElement('div');
      errBox.className = 'wb-inline-error';
      errBox.textContent = props.ctx.ui.t('shell.err.slot', err instanceof Error ? err.message : String(err));
      hostEl.replaceChildren(errBox);
    }
  });

  onCleanup(() => {
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
    mountedContrib = null;
  });

  return <div class="wb-slot-item" ref={hostEl} />;
}

function ViewHostPane(props: {
  viewId: string;
  active: boolean;
  ctx: PluginContext;
}) {
  let hostEl: HTMLDivElement | undefined;
  const views = useSdkSignal(props.ctx.ui.views);
  let mountedDef: ViewContribution | null = null;
  let cleanup: Disposable | null = null;

  createEffect(() => {
    const def = views().find((v) => v.id === props.viewId);
    if (!def || !hostEl || mountedDef === def) return;
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
    mountedDef = def;
    hostEl.replaceChildren();
    try {
      const res = def.mount(hostEl, { ctx: props.ctx, presentation: 'view' });
      cleanup = typeof res === 'function' ? res : null;
    } catch (err) {
      console.error(`[ViewHostPane] View "${def.id}" mount failed:`, err);
      const errBox = document.createElement('div');
      errBox.className = 'wb-inline-error';
      errBox.textContent = props.ctx.ui.t('shell.err.view', def.title, err instanceof Error ? err.message : String(err));
      hostEl.replaceChildren(errBox);
    }
  });

  onCleanup(() => {
    if (cleanup) cleanup();
    mountedDef = null;
  });

  return (
    <div
      ref={hostEl}
      class="wb-view-pane"
      data-view-id={props.viewId}
      style={{ display: props.active ? 'flex' : 'none' }}
    />
  );
}

function FloatingViewWindow(props: {
  viewId: string;
  ctx: PluginContext;
}) {
  let windowEl: HTMLElement | undefined;
  let bodyEl: HTMLDivElement | undefined;
  const views = useSdkSignal(props.ctx.ui.views);
  const floatingList = useSdkSignal(props.ctx.ui.floatingViews);
  const { t, tOr } = useI18n(props.ctx);

  const viewDef = createMemo(() => views().find((v) => v.id === props.viewId));
  const floatState = createMemo(() => floatingList().find((f) => f.viewId === props.viewId));

  let mountedDef: ViewContribution | null = null;
  let cleanup: Disposable | null = null;

  createEffect(() => {
    const def = viewDef();
    if (!def || !bodyEl || mountedDef === def) return;
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
    mountedDef = def;
    bodyEl.replaceChildren();
    const res = def.mount(bodyEl, { ctx: props.ctx, presentation: 'floating' });
    cleanup = typeof res === 'function' ? res : null;
  });

  onCleanup(() => {
    if (cleanup) cleanup();
    mountedDef = null;
  });

  // Zero-reflow GPU translate3d drag; commit to kernel store once on pointerup
  const onHeaderPointerDown = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const state = floatState();
    if (!state || !windowEl) return;
    e.preventDefault();
    props.ctx.ui.focusFloatingView(props.viewId);

    const handle = e.currentTarget as HTMLElement;
    const win = windowEl;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = state.rect.x;
    const origY = state.rect.y;
    let finalX = origX;
    let finalY = origY;
    let rafPending = false;

    const onMove = (ev: PointerEvent) => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      finalX = Math.max(8, Math.min(vw - 140, Math.round(origX + (ev.clientX - startX))));
      finalY = Math.max(8, Math.min(vh - 60, Math.round(origY + (ev.clientY - startY))));
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          win.style.transform = `translate3d(${finalX - origX}px, ${finalY - origY}px, 0)`;
        });
      }
    };

    const onUp = (ev: PointerEvent) => {
      try { handle.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      win.style.transform = '';
      if (finalX !== origX || finalY !== origY) {
        props.ctx.ui.updateFloatingViewRect(props.viewId, { x: finalX, y: finalY });
      }
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  // rAF-throttled local resize; commit to kernel store once on pointerup
  const onResizePointerDown = (e: PointerEvent) => {
    const state = floatState();
    if (!state || !windowEl) return;
    e.preventDefault();
    e.stopPropagation();
    props.ctx.ui.focusFloatingView(props.viewId);

    const handle = e.currentTarget as HTMLElement;
    const win = windowEl;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    const origW = state.rect.width;
    const origH = state.rect.height;
    let finalW = origW;
    let finalH = origH;
    let rafPending = false;

    const onMove = (ev: PointerEvent) => {
      finalW = Math.max(360, Math.min(window.innerWidth - 24, Math.round(origW + (ev.clientX - startX))));
      finalH = Math.max(240, Math.min(window.innerHeight - 24, Math.round(origH + (ev.clientY - startY))));
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          win.style.width = `${finalW}px`;
          win.style.height = `${finalH}px`;
        });
      }
    };

    const onUp = (ev: PointerEvent) => {
      try { handle.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      if (finalW !== origW || finalH !== origH) {
        props.ctx.ui.updateFloatingViewRect(props.viewId, { width: finalW, height: finalH });
      }
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  const openViewDocs = () => {
    const owner = props.ctx.plugins.findOwnerPluginId('view', props.viewId);
    if (owner) props.ctx.ui.openPluginDocs(owner);
  };

  return (
    <Show when={floatState() && viewDef()}>
      <section
        ref={windowEl}
        class="wb-floating-window wb-panel"
        data-floating-view={props.viewId}
        role="region"
        aria-label={`${tOr(`view.${viewDef()!.id}`, viewDef()!.title)} ${t('shell.float.badge')}`}
        style={{
          left: `${floatState()!.rect.x}px`,
          top: `${floatState()!.rect.y}px`,
          width: `${floatState()!.rect.width}px`,
          height: `${floatState()!.rect.height}px`,
          'z-index': floatState()!.zIndex,
        }}
        onPointerDown={() => props.ctx.ui.focusFloatingView(props.viewId)}
      >
        <header class="wb-floating-header" onPointerDown={onHeaderPointerDown}>
          <div class="wb-floating-title">
            <span class="wb-status-dot state-running" />
            <strong>{tOr(`view.${viewDef()!.id}`, viewDef()!.title)}</strong>
            <span class="wb-badge is-ext">{t('shell.float.badge')}</span>
          </div>
          <div class="wb-card-actions">
            <button
              type="button"
              class="wb-icon-btn"
              title={t('shell.float.fullscreenTitle')}
              onClick={() => {
                props.ctx.ui.closeFloatingView(props.viewId);
                props.ctx.ui.setActiveView(props.viewId);
              }}
            >
              {t('shell.float.fullscreen')}
            </button>
            <button type="button" class="wb-icon-btn" title={t('shell.float.docs')} onClick={openViewDocs}>
              ?
            </button>
            <button
              type="button"
              class="wb-icon-btn is-danger"
              title={t('shell.float.close')}
              onClick={() => props.ctx.ui.closeFloatingView(props.viewId)}
            >
              ×
            </button>
          </div>
        </header>

        <div class="wb-floating-body" ref={bodyEl} />

        <div
          class="wb-resize-handle"
          title={t('shell.float.resize')}
          onPointerDown={onResizePointerDown}
        />
      </section>
    </Show>
  );
}

/**
 * Persistent widget host card keyed by primitive widgetId.
 */
function WidgetHostCard(props: {
  widgetId: string;
  ctx: PluginContext;
  activeTabId: string;
  draggingWidgetId: () => string | null;
  dragOverWidgetId: () => string | null;
  onDragStartWidget: (id: string) => void;
  onDragOverWidget: (id: string) => void;
  onDropWidget: (targetId: string) => void;
  onDragEndWidget: () => void;
}) {
  let cardEl: HTMLElement | undefined;
  let bodyEl: HTMLDivElement | undefined;
  let renameInputEl: HTMLInputElement | undefined;
  let menuWrapEl: HTMLDivElement | undefined;

  const widgets = useSdkSignal(props.ctx.ui.widgets);
  const widgetDefs = useSdkSignal(props.ctx.ui.widgetDefinitions);
  const tabs = useSdkSignal(props.ctx.ui.tabs);
  const graph = useSdkSignal(props.ctx.flow.graph);
  const { t, tOr, label, lang } = useI18n(props.ctx);

  const widget = createMemo(() => widgets().find((w) => w.id === props.widgetId));
  const widgetDef = createMemo(() => {
    const w = widget();
    return w ? widgetDefs().find((d) => d.type === w.type) : undefined;
  });
  const displayWidgetTitle = () => label(widget()?.title);
  const displayWidgetDefTitle = () => {
    const d = widgetDef();
    return d ? tOr(`widgetDef.${d.type}`, label(d.title)) : '';
  };
  const connSummary = createMemo(() => {
    lang();
    const w = widget();
    return w ? summarizeNodeConnections(graph(), w.nodeId, props.ctx.ui) : { inCount: 0, outCount: 0, total: 0, tooltip: '' };
  });

  const [editingTitle, setEditingTitle] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal('');
  const [resizingLabel, setResizingLabel] = createSignal<string | null>(null);
  const [dimSource, setDimSource] = createSignal(false);
  const [justDropped, setJustDropped] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(false);

  createEffect(() => {
    if (!menuOpen()) return;
    const onDocPointerDown = (e: PointerEvent) => {
      if (menuWrapEl && !menuWrapEl.contains(e.target as Node | null)) {
        setMenuOpen(false);
      }
    };
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown);
    onCleanup(() => {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('keydown', onDocKeyDown);
    });
  });

  const configSig = createSdkSignal<Record<string, unknown>>(widget()?.config ?? {});

  let mountedDefRef: unknown = null;
  let activeCleanup: Disposable | null = null;
  let activeDisposables: Disposable[] = [];

  createEffect(() => {
    const w = widget();
    if (w) configSig.set(w.config);
  });

  createEffect(() => {
    const w = widget();
    const def = widgetDef();
    if (!w || !bodyEl || !def) return;
    if (mountedDefRef === def) return;

    if (activeCleanup) {
      activeCleanup();
      activeCleanup = null;
    }
    for (const d of activeDisposables) d();
    activeDisposables = [];

    mountedDefRef = def;
    bodyEl.replaceChildren();

    try {
      const cleanup = def.mount(bodyEl, {
        widgetId: w.id,
        nodeId: w.nodeId,
        title: w.title,
        config: configSig,
        updateConfig: (patch) => props.ctx.ui.updateWidget(w.id, { config: patch }),
        onPacket: (portId, handler) => {
          const d = props.ctx.flow.subscribeNodeInput(w.nodeId, portId, handler);
          activeDisposables.push(d);
          return d;
        },
        emit: (portId, kind, payload, meta) =>
          props.ctx.flow.dispatchPacket(w.nodeId, portId, kind, payload, meta),
        ctx: props.ctx,
      });
      activeCleanup = typeof cleanup === 'function' ? cleanup : null;
    } catch (err) {
      console.error(`[WidgetHostCard] Widget "${w.type}" (${w.id}) mount failed:`, err);
      const errBox = document.createElement('div');
      errBox.className = 'wb-inline-error';
      errBox.textContent = props.ctx.ui.t('shell.err.widget', def.title, err instanceof Error ? err.message : String(err));
      bodyEl.replaceChildren(errBox);
    }
  });

  onCleanup(() => {
    if (activeCleanup) activeCleanup();
    for (const d of activeDisposables) d();
    activeDisposables = [];
    mountedDefRef = null;
  });

  const visibleInTab = () => widget()?.tabId === props.activeTabId;

  const beginRename = () => {
    const w = widget();
    if (!w) return;
    setTitleDraft(label(w.title));
    setEditingTitle(true);
    requestAnimationFrame(() => {
      renameInputEl?.focus();
      renameInputEl?.select();
    });
  };

  const commitRename = () => {
    if (!editingTitle()) return;
    const clean = titleDraft().trim();
    if (clean) {
      props.ctx.ui.updateWidget(props.widgetId, { title: clean });
    }
    setEditingTitle(false);
  };

  const setWidthSpan = (colSpan: number) => {
    const w = widget();
    if (!w) return;
    props.ctx.ui.updateWidget(w.id, { colSpan });
    setMenuOpen(false);
  };

  const openWidgetDocs = () => {
    const w = widget();
    if (!w) return;
    setMenuOpen(false);
    const owner = props.ctx.plugins.findOwnerPluginId('widget', w.type);
    if (owner) props.ctx.ui.openPluginDocs(owner);
  };

  const moveToTab = (targetTabId: string) => {
    const w = widget();
    setMenuOpen(false);
    if (!w || w.tabId === targetTabId) return;
    props.ctx.ui.updateWidget(w.id, { tabId: targetTabId });
    const targetName = label(tabs().find((tab) => tab.id === targetTabId)?.title ?? targetTabId);
    props.ctx.ui.showToast(t('shell.widget.moved', label(w.title), targetName));
  };

  // Zero-broadcast rAF resize; commits final colSpan + heightPx once on pointerup
  const onResizePointerDown = (e: PointerEvent) => {
    const w = widget();
    if (!w || !cardEl) return;
    e.preventDefault();
    e.stopPropagation();

    const handle = e.currentTarget as HTMLElement;
    const card = cardEl;
    handle.setPointerCapture(e.pointerId);

    const startX = e.clientX;
    const startY = e.clientY;
    const rect = card.getBoundingClientRect();
    const gridRect = card.parentElement?.getBoundingClientRect();
    const gridWidth = Math.max(320, gridRect?.width ?? rect.width);
    const startW = rect.width;
    const startH = rect.height;
    let finalCols = w.colSpan;
    let finalH = Math.round(startH);
    let rafPending = false;

    const onMove = (ev: PointerEvent) => {
      const nextW = Math.max(220, startW + (ev.clientX - startX));
      finalH = Math.max(240, Math.min(860, Math.round(startH + (ev.clientY - startY))));
      finalCols = Math.max(3, Math.min(12, Math.round((nextW / gridWidth) * 12)));
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          card.style.gridColumn = `span ${finalCols}`;
          card.style.height = `${finalH}px`;
          setResizingLabel(`${finalCols}/12 · ${finalH}px`);
        });
      }
    };

    const onUp = (ev: PointerEvent) => {
      try { handle.releasePointerCapture(ev.pointerId); } catch { /* ignore */ }
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      setResizingLabel(null);
      props.ctx.ui.updateWidget(w.id, { colSpan: finalCols, heightPx: finalH });
    };

    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };

  const isCustomNamed = () => {
    const w = widget();
    const def = widgetDef();
    if (!w || !def) return false;
    const defTitle = displayWidgetDefTitle();
    return !w.title.startsWith(def.title) && !displayWidgetTitle().startsWith(defTitle);
  };

  const handleCardDragStart = (e: DragEvent) => {
    const target = e.target as HTMLElement | null;
    if (editingTitle() || menuOpen() || target?.closest('button, select, input, textarea, .wb-card-menu')) {
      e.preventDefault();
      return;
    }
    if (e.dataTransfer) {
      e.dataTransfer.setData('text/plain', props.widgetId);
      e.dataTransfer.effectAllowed = 'move';
      if (cardEl && typeof e.dataTransfer.setDragImage === 'function') {
        const rect = cardEl.getBoundingClientRect();
        const offsetX = Math.max(16, Math.min(rect.width - 16, e.clientX - rect.left));
        const offsetY = Math.max(12, Math.min(48, e.clientY - rect.top));
        e.dataTransfer.setDragImage(cardEl, offsetX, offsetY);
      }
    }
    props.onDragStartWidget(props.widgetId);
    requestAnimationFrame(() => {
      if (props.draggingWidgetId() === props.widgetId) setDimSource(true);
    });
  };

  const handleCardDragEnd = () => {
    setDimSource(false);
    props.onDragEndWidget();
  };

  return (
    <section
      ref={cardEl}
      class={`wb-widget-card wb-panel ${dimSource() && props.draggingWidgetId() === props.widgetId ? 'is-dragging' : ''} ${
        props.dragOverWidgetId() === props.widgetId ? 'is-drag-over' : ''
      } ${justDropped() ? 'is-dropped' : ''} ${menuOpen() ? 'has-menu-open' : ''}`}
      style={{
        'grid-column': `span ${widget()?.colSpan ?? 6}`,
        height: `${widget()?.heightPx ?? 380}px`,
        display: visibleInTab() ? 'flex' : 'none',
      }}
      data-widget-id={props.widgetId}
      data-widget-type={widget()?.type}
      data-render-surface={widgetDef()?.renderSurface}
      onDragOver={(e) => {
        if (!props.draggingWidgetId() || props.draggingWidgetId() === props.widgetId) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        props.onDragOverWidget(props.widgetId);
      }}
      onDragLeave={(e) => {
        if (cardEl && !cardEl.contains(e.relatedTarget as Node | null) && props.dragOverWidgetId() === props.widgetId) {
          props.onDragOverWidget('');
        }
      }}
      onDrop={(e) => {
        if (!props.draggingWidgetId()) return;
        e.preventDefault();
        props.onDropWidget(props.widgetId);
        setJustDropped(true);
        setTimeout(() => setJustDropped(false), 320);
      }}
    >
      <header
        class="wb-card-header is-draggable"
        draggable={!editingTitle() && !menuOpen()}
        onDragStart={handleCardDragStart}
        onDragEnd={handleCardDragEnd}
      >
        <div class="wb-card-title-group">
          <span class="wb-drag-handle" title={t('shell.widget.drag')}>⋮⋮</span>

          <Show
            when={editingTitle()}
            fallback={
              <strong
                class="wb-card-title"
                title={t('shell.widget.dblRename', displayWidgetTitle())}
                onDblClick={beginRename}
              >
                {displayWidgetTitle()}
              </strong>
            }
          >
            <input
              ref={renameInputEl}
              class="wb-inline-rename"
              aria-label={t('shell.widget.renameAria')}
              value={titleDraft()}
              onInput={(e) => setTitleDraft(e.currentTarget.value)}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitRename();
                if (e.key === 'Escape') setEditingTitle(false);
              }}
            />
          </Show>

          <Show when={isCustomNamed() && widgetDef()}>
            <span class="wb-badge" title={t('shell.widget.typeTip', displayWidgetDefTitle())}>
              {displayWidgetDefTitle()}
            </span>
          </Show>
        </div>

        <div class="wb-card-actions">
          <Show when={(widgetDef()?.ports.length ?? 0) > 0}>
            <button
              type="button"
              class={`wb-icon-btn wb-route-btn ${connSummary().total > 0 ? 'is-linked' : ''}`}
              title={connSummary().tooltip}
              aria-label={t('shell.widget.routeAria', displayWidgetTitle())}
              onClick={() => {
                const w = widget();
                if (w) props.ctx.ui.openNodeRouting(w.nodeId);
              }}
            >
              ⇄ <span class="wb-mono">{connSummary().total}</span>
            </button>
          </Show>

          <div ref={menuWrapEl} class="wb-card-menu-wrap">
            <button
              type="button"
              class={`wb-icon-btn wb-card-menu-btn ${menuOpen() ? 'is-active' : ''}`}
              title={t('shell.widget.menuTitle')}
              aria-label={`${displayWidgetTitle()} · ${t('shell.widget.menuAria')}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen()}
              onClick={() => setMenuOpen((v) => !v)}
            >
              ⋯
            </button>

            <Show when={menuOpen()}>
              <div class="wb-card-menu" role="menu" aria-label={t('shell.widget.menuAria')}>
                <div class="wb-card-menu-sec">
                  <span class="wb-card-menu-label">{t('shell.widget.menuTab')}</span>
                  <div class="wb-card-menu-tabs">
                    <For each={tabs()}>
                      {(tab) => (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={widget()?.tabId === tab.id}
                          class={`wb-card-menu-item ${widget()?.tabId === tab.id ? 'is-selected' : ''}`}
                          onClick={() => moveToTab(tab.id)}
                        >
                          <span class="wb-card-menu-item-text">{label(tab.title)}</span>
                          <Show when={widget()?.tabId === tab.id}>
                            <span class="wb-card-menu-check">✓</span>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                <div class="wb-card-menu-sec">
                  <span class="wb-card-menu-label">{t('shell.widget.menuWidth')}</span>
                  <div class="wb-card-menu-widths">
                    <For each={[4, 6, 8, 12]}>
                      {(cols) => (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={widget()?.colSpan === cols}
                          class={`wb-card-width-btn wb-mono ${widget()?.colSpan === cols ? 'is-selected' : ''}`}
                          onClick={() => setWidthSpan(cols)}
                        >
                          {cols}/12
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                <div class="wb-card-menu-ops">
                  <button
                    type="button"
                    role="menuitem"
                    class="wb-card-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      beginRename();
                    }}
                  >
                    <span>{t('shell.widget.menuRename')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    class="wb-card-menu-item"
                    onClick={openWidgetDocs}
                  >
                    <span>{t('shell.widget.menuDocs')}</span>
                  </button>
                </div>
              </div>
            </Show>
          </div>

          <button
            type="button"
            class="wb-icon-btn is-danger"
            title={t('shell.widget.close')}
            aria-label={`${t('shell.widget.close')} ${displayWidgetTitle()}`}
            onClick={() => void props.ctx.ui.removeWidgetAsync(props.widgetId)}
          >
            ×
          </button>
        </div>
      </header>

      <div class="wb-card-body" ref={bodyEl} />

      <Show when={resizingLabel()}>
        {(lbl) => <div class="wb-resize-badge wb-mono">{lbl()}</div>}
      </Show>
      <div
        class="wb-resize-handle"
        title={t('shell.widget.resize')}
        onPointerDown={onResizePointerDown}
      />
    </section>
  );
}

/**
 * Multi-tab freeform workspace canvas registered as a standard ViewContribution ('view.workspace').
 */
export function WorkspaceCanvasView(props: ViewMountProps) {
  const tabs = useSdkSignal(props.ctx.ui.tabs);
  const activeTabId = useSdkSignal(props.ctx.ui.activeTabId);
  const widgets = useSdkSignal(props.ctx.ui.widgets);
  const widgetDefs = useSdkSignal(props.ctx.ui.widgetDefinitions);
  const { t, tOr, label } = useI18n(props.ctx);

  const [addWidgetType, setAddWidgetType] = createSignal('scope');
  const [editingTabId, setEditingTabId] = createSignal<string | null>(null);
  const [tabDraft, setTabDraft] = createSignal('');
  const [draggingTabId, setDraggingTabId] = createSignal<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = createSignal<string | null>(null);
  const [draggingWidgetId, setDraggingWidgetId] = createSignal<string | null>(null);
  const [dragOverWidgetId, setDragOverWidgetId] = createSignal<string | null>(null);

  const tabIds = createMemo(() => tabs().map((tab) => tab.id), [], { equals: sameStringArray });
  const getTab = (id: string) => tabs().find((tab) => tab.id === id);
  const widgetIds = createMemo(() => widgets().map((w) => w.id), [], { equals: sameStringArray });
  const widgetDefOptions = createMemo(() =>
    widgetDefs().map((d) => ({ value: d.type, label: tOr(`widgetDef.${d.type}`, label(d.title)) })),
  );

  const currentTabWidgetCount = () => widgets().filter((w) => w.tabId === activeTabId()).length;

  const startTabRename = (tabId: string) => {
    const tab = getTab(tabId);
    if (!tab) return;
    setTabDraft(label(tab.title));
    setEditingTabId(tabId);
  };

  const commitTabRename = (tabId: string) => {
    if (editingTabId() !== tabId) return;
    const clean = tabDraft().trim();
    if (clean) props.ctx.ui.renameTab(tabId, clean);
    setEditingTabId(null);
  };

  return (
    <div class="wb-workspace-pane">
      <div class="wb-tabbar wb-panel">
        <div class="wb-tab-list" role="tablist" aria-label={t('shell.tab.aria')}>
          <For each={tabIds()}>
            {(tabId) => (
              <div
                class={`wb-tab-item ${activeTabId() === tabId ? 'is-active' : ''} ${
                  draggingTabId() === tabId ? 'is-dragging' : ''
                } ${dragOverTabId() === tabId ? 'is-drag-over' : ''}`}
                data-tab-id={tabId}
                draggable={editingTabId() !== tabId}
                onDragStart={(e) => {
                  e.dataTransfer?.setData('text/plain', tabId);
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                  setDraggingTabId(tabId);
                }}
                onDragOver={(e) => {
                  if (!draggingTabId() || draggingTabId() === tabId) return;
                  e.preventDefault();
                  setDragOverTabId(tabId);
                }}
                onDrop={(e) => {
                  const from = draggingTabId();
                  if (!from) return;
                  e.preventDefault();
                  props.ctx.ui.reorderTab(from, tabId);
                  setDraggingTabId(null);
                  setDragOverTabId(null);
                }}
                onDragEnd={() => {
                  setDraggingTabId(null);
                  setDragOverTabId(null);
                }}
              >
                <Show
                  when={editingTabId() === tabId}
                  fallback={
                    <>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={activeTabId() === tabId}
                        class="wb-tab-btn"
                        title={t('shell.tab.hint')}
                        onClick={() => props.ctx.ui.setActiveTab(tabId)}
                        onDblClick={() => startTabRename(tabId)}
                      >
                        {label(getTab(tabId)?.title)}
                      </button>
                      <button
                        type="button"
                        class="wb-tab-edit"
                        title={t('shell.tab.rename')}
                        onClick={(e) => {
                          e.stopPropagation();
                          startTabRename(tabId);
                        }}
                      >
                        ✎
                      </button>
                      <Show when={tabs().length > 1}>
                        <button
                          type="button"
                          class="wb-tab-close"
                          title={t('shell.tab.close')}
                          onClick={() => void props.ctx.ui.removeTabAsync(tabId)}
                        >
                          ×
                        </button>
                      </Show>
                    </>
                  }
                >
                  <input
                    class="wb-tab-rename-input"
                    aria-label={t('shell.tab.renameAria')}
                    value={tabDraft()}
                    ref={(el) => requestAnimationFrame(() => { el.focus(); el.select(); })}
                    onInput={(e) => setTabDraft(e.currentTarget.value)}
                    onBlur={() => commitTabRename(tabId)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') commitTabRename(tabId);
                      if (e.key === 'Escape') setEditingTabId(null);
                    }}
                  />
                </Show>
              </div>
            )}
          </For>
          <button
            type="button"
            class="wb-tab-add"
            title={t('shell.tab.addTitle')}
            onClick={() => {
              const created = props.ctx.ui.addTab();
              props.ctx.ui.setActiveTab(created.id);
            }}
          >
            {t('shell.tab.add')}
          </button>
        </div>

        <div class="wb-tab-actions">
          <StableSelect
            class="wb-mini-select"
            ariaLabel={t('shell.widget.selectAria')}
            value={addWidgetType()}
            options={widgetDefOptions()}
            onChange={setAddWidgetType}
          />
          <button
            type="button"
            class="wb-btn-primary"
            onClick={() => {
              const created = props.ctx.ui.addWidget(addWidgetType());
              props.ctx.ui.showToast(t('shell.widget.added', label(created.title)));
            }}
          >
            {t('shell.widget.add')}
          </button>
        </div>
      </div>

      <Show when={currentTabWidgetCount() === 0}>
        <div class="wb-panel wb-empty-tab">
          <strong>{t('shell.emptyTab.title')}</strong>
          <span class="wb-muted">{t('shell.emptyTab.desc')}</span>
        </div>
      </Show>

      <div class="wb-canvas-grid">
        <For each={widgetIds()}>
          {(widgetId) => (
            <WidgetHostCard
              widgetId={widgetId}
              ctx={props.ctx}
              activeTabId={activeTabId()}
              draggingWidgetId={draggingWidgetId}
              dragOverWidgetId={dragOverWidgetId}
              onDragStartWidget={(id) => setDraggingWidgetId(id)}
              onDragOverWidget={(id) => setDragOverWidgetId(id || null)}
              onDropWidget={(targetId) => {
                const from = draggingWidgetId();
                if (from && from !== targetId) {
                  props.ctx.ui.reorderWidget(from, targetId);
                }
                setDraggingWidgetId(null);
                setDragOverWidgetId(null);
              }}
              onDragEndWidget={() => {
                setDraggingWidgetId(null);
                setDragOverWidgetId(null);
              }}
            />
          )}
        </For>
      </div>
    </div>
  );
}

function TransportSourceCard(props: { nodeId: string; ctx: PluginContext; canRemove: boolean }) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const nodeDefs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const { t, tOr, label, lang } = useI18n(props.ctx);

  const node = createMemo(() => graph().nodes.find((n) => n.id === props.nodeId));
  const statusSig = props.ctx.flow.getNodeStatus(props.nodeId);
  const liveStatus = statusSig
    ? useSdkSignal(statusSig)
    : () => node()?.status ?? { state: 'idle' as const };
  const def = createMemo(() => {
    const n = node();
    return n ? nodeDefs().find((d) => d.type === n.type) : undefined;
  });
  const connSummary = createMemo(() => {
    lang();
    return summarizeNodeConnections(graph(), props.nodeId, props.ctx.ui);
  });

  // Stable contextual payload for nested `transport.card.tools` plugin slots
  const slotPayload = createMemo<TransportCardSlotPayload | undefined>(() => {
    const n = node();
    const d = def();
    if (!n || !d) return undefined;
    return { nodeId: n.id, node: n, definition: d };
  });

  let panelHost: HTMLDivElement | undefined;
  let panelCleanup: Disposable | null = null;
  let mountedFn: unknown = null;

  createEffect(() => {
    const d = def();
    const mountFn = d?.mountConfigPanel;
    if (!panelHost) return;
    if (!mountFn) {
      if (panelCleanup) {
        panelCleanup();
        panelCleanup = null;
      }
      mountedFn = null;
      return;
    }
    if (mountedFn === mountFn) return;
    if (panelCleanup) {
      panelCleanup();
      panelCleanup = null;
    }
    mountedFn = mountFn;
    panelHost.replaceChildren();

    const configSig =
      props.ctx.flow.getNodeConfigSignal(props.nodeId) ??
      createSdkSignal<Record<string, unknown>>({ ...(solidUntrack(node)?.config ?? {}) });
    const statusSig =
      props.ctx.flow.getNodeStatus(props.nodeId) ??
      createSdkSignal(solidUntrack(node)?.status ?? { state: 'idle' as const });

    const res = solidUntrack(() =>
      sdkUntrack(() =>
        mountFn(panelHost!, {
          nodeId: props.nodeId,
          config: configSig,
          status: statusSig,
          updateConfig: (patch) => props.ctx.flow.updateNodeConfig(props.nodeId, patch as Record<string, unknown>),
          invoke: (action, payload) => props.ctx.flow.invokeNode(props.nodeId, action, payload),
          ctx: props.ctx,
        }),
      ),
    );
    panelCleanup = typeof res === 'function' ? res : null;
  });

  onCleanup(() => {
    if (panelCleanup) {
      panelCleanup();
      panelCleanup = null;
    }
    mountedFn = null;
  });

  const openOwnerDocs = () => {
    const d = def();
    if (!d) return;
    const owner = props.ctx.plugins.findOwnerPluginId('node', d.type);
    if (owner) props.ctx.ui.openPluginDocs(owner);
  };

  const handleFallbackToggle = async () => {
    const n = node();
    if (!n) return;
    try {
      if (liveStatus().state === 'running') {
        await props.ctx.flow.stopNode(n.id);
      } else {
        await props.ctx.flow.startNode(n.id);
      }
    } catch (err) {
      props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  return (
    <Show when={Boolean(node() && def())}>
      <section class="wb-panel wb-side-card" data-transport-node={props.nodeId}>
        <div class="wb-side-title">
          <h3>{label(node()!.title)}</h3>
          <div class="wb-side-title-right">
            <span class={`wb-status-pill state-${liveStatus().state}`}>
              {liveStatus().label
                ? label(liveStatus().label)
                : liveStatus().state === 'running'
                  ? t('shell.status.running')
                  : t('shell.status.idle')}
            </span>
            <Show when={def()!.ports.length > 0}>
              <button
                type="button"
                class={`wb-icon-btn wb-route-btn ${connSummary().total > 0 ? 'is-linked' : ''}`}
                title={connSummary().tooltip}
                aria-label={t('shell.widget.routeAria', label(node()!.title))}
                onClick={() => props.ctx.ui.openNodeRouting(props.nodeId)}
              >
                ⇄ <span class="wb-mono">{connSummary().total}</span>
              </button>
            </Show>
            <button
              type="button"
              class="wb-icon-btn"
              title={t('shell.source.docs', tOr(`nodeDef.${def()!.type}`, label(def()!.title)))}
              onClick={openOwnerDocs}
            >
              ?
            </button>
            <Show when={props.canRemove}>
              <button
                type="button"
                class="wb-icon-btn is-danger"
                title={t('shell.source.remove')}
                onClick={() => void props.ctx.flow.removeNodeAsync(props.nodeId)}
              >
                ×
              </button>
            </Show>
          </div>
        </div>

        <Show
          when={def()!.mountConfigPanel}
          fallback={
            <div class="wb-transport-panel">
              <Show when={def()!.description}>
                <p class="wb-muted">{tOr(`nodeDesc.${def()!.type}`, def()!.description!)}</p>
              </Show>
              <button type="button" class="wb-btn-primary wb-full" onClick={() => void handleFallbackToggle()}>
                {liveStatus().state === 'running' ? t('shell.source.stop') : t('shell.source.start')}
              </button>
            </div>
          }
        >
          <div ref={panelHost} class="wb-transport-panel-host" />
        </Show>

        {/* Contextual Plugin-in-Plugin Extension Slot:
            Any tool plugin (e.g. Loopback self-test, Recorder, Heartbeat) matching this transport's port capabilities mounts here automatically */}
        <SlotOutlet
          name="transport.card.tools"
          ctx={props.ctx}
          payload={slotPayload()}
          class="wb-transport-tools-slot"
        />
      </section>
    </Show>
  );
}

function SourceDrawer(props: { ctx: PluginContext }) {
  const graph = useSdkSignal(props.ctx.flow.graph);
  const nodeDefs = useSdkSignal(props.ctx.flow.nodeDefinitions);
  const { t, tOr, label } = useI18n(props.ctx);
  const [addType, setAddType] = createSignal('');

  const transportDefs = createMemo(() => nodeDefs().filter((d) => d.category === 'transport'));

  const transportNodeIds = createMemo(
    () => {
      const defTypeSet = new Set(transportDefs().map((d) => d.type));
      return graph().nodes.filter((n) => defTypeSet.has(n.type)).map((n) => n.id);
    },
    [],
    { equals: sameStringArray },
  );

  const addOptions = createMemo(() => [
    { value: '', label: t('shell.source.placeholder') },
    ...transportDefs().map((d) => ({ value: d.type, label: tOr(`nodeDef.${d.type}`, label(d.title)) })),
  ]);

  const handleAddTransport = () => {
    const type = addType() || transportDefs()[0]?.type;
    if (!type) return;
    const def = transportDefs().find((d) => d.type === type);
    const sameCount = graph().nodes.filter((n) => n.type === type).length;
    const baseTitle = def?.title ?? type;
    const title = sameCount > 0 ? `${baseTitle} #${sameCount + 1}` : baseTitle;
    props.ctx.flow.addNode(type, { title, x: 24, y: 36 + transportNodeIds().length * 180 });
    setAddType('');
    props.ctx.ui.showToast(t('shell.source.added', label(title)));
  };

  return (
    <aside class="wb-sidebar" aria-label={t('shell.drawer.aria')}>
      <For each={transportNodeIds()}>
        {(nodeId) => (
          <TransportSourceCard
            nodeId={nodeId}
            ctx={props.ctx}
            canRemove={transportNodeIds().length > 1 && nodeId !== 'serial_main' && nodeId !== 'mock_main'}
          />
        )}
      </For>

      <Show when={transportDefs().length > 0}>
        <div class="wb-panel wb-side-add">
          <StableSelect
            class="wb-mini-select"
            ariaLabel={t('shell.source.selectAria')}
            value={addType()}
            options={addOptions()}
            onChange={setAddType}
          />
          <button type="button" class="wb-btn-secondary" onClick={handleAddTransport}>
            {t('shell.source.add')}
          </button>
        </div>
      </Show>
    </aside>
  );
}

function matchesKeyboardShortcut(e: KeyboardEvent, shortcut: string): boolean {
  const parts = shortcut.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
  if (parts.length === 0) return false;
  const keyPart = parts[parts.length - 1];
  const needCtrl = parts.includes('ctrl') || parts.includes('control');
  const needAlt = parts.includes('alt');
  const needShift = parts.includes('shift');
  const needMeta = parts.includes('meta') || parts.includes('cmd');
  if (e.ctrlKey !== needCtrl || e.altKey !== needAlt || e.shiftKey !== needShift || e.metaKey !== needMeta) {
    return false;
  }
  return e.key.toLowerCase() === keyPart;
}

export function WorkbenchShellView(props: { ctx: PluginContext }) {
  const views = useSdkSignal(props.ctx.ui.views);
  const activeViewId = useSdkSignal(props.ctx.ui.activeViewId);
  const floatingViews = useSdkSignal(props.ctx.ui.floatingViews);
  const plugins = useSdkSignal(props.ctx.plugins.plugins);
  const drawerOpen = useSdkSignal(props.ctx.ui.drawerOpen);
  const themes = useSdkSignal(props.ctx.ui.themes);
  const commands = useSdkSignal(props.ctx.ui.commands);
  const activeThemeId = useSdkSignal(props.ctx.ui.activeThemeId);
  const colorScheme = useSdkSignal(props.ctx.ui.colorScheme);
  const availableLanguages = useSdkSignal(props.ctx.ui.availableLanguages);
  const { lang: language, t: tr, tOr } = useI18n(props.ctx);

  // Global CommandContribution.shortcut dispatcher
  createEffect(() => {
    const cmdList = commands();
    if (!cmdList.some((c) => Boolean(c.shortcut))) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
        return;
      }
      for (const cmd of cmdList) {
        if (cmd.shortcut && matchesKeyboardShortcut(e, cmd.shortcut)) {
          e.preventDefault();
          void props.ctx.executeCommand(cmd.id).catch((err) => {
            props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true);
          });
          return;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  const [confirmReset, setConfirmReset] = createSignal(false);
  let resetConfirmTimer: ReturnType<typeof setTimeout> | null = null;

  onCleanup(() => {
    if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
  });

  const viewIds = createMemo(() => views().map((v) => v.id), [], { equals: sameStringArray });
  const getView = (id: string) => views().find((v) => v.id === id);
  const floatingIds = createMemo(() => floatingViews().map((f) => f.viewId), [], { equals: sameStringArray });
  const themeOptions = createMemo(() =>
    themes().map((th) => ({ value: th.id, label: tOr(`theme.${th.id}`, th.name) })),
  );
  const languageOptions = createMemo(() =>
    availableLanguages().map((code) => ({ value: code, label: tOr(`lang.label.${code}`, code) })),
  );

  const handleResetClick = async () => {
    if (!confirmReset()) {
      setConfirmReset(true);
      if (resetConfirmTimer) clearTimeout(resetConfirmTimer);
      resetConfirmTimer = setTimeout(() => setConfirmReset(false), 3500);
      return;
    }
    if (resetConfirmTimer) {
      clearTimeout(resetConfirmTimer);
      resetConfirmTimer = null;
    }
    setConfirmReset(false);
    await props.ctx.storage.resetWorkspace();
    props.ctx.ui.showToast(tr('shell.reset.toast'));
  };

  return (
    <div class="wb-shell">
      <header class="wb-header wb-panel">
        <div class="wb-brand">
          <div class="wb-brand-identity" title={tr('shell.brand.title')}>
            <span class="wb-brand-mark" aria-hidden="true">
              <img src="./platform-logo.svg" alt="" width="28" height="28" />
            </span>
            <div class="wb-brand-copy">
              <h1>Yorozuya Kobo</h1>
              <small>DATAFLOW</small>
            </div>
          </div>
          <span class="wb-header-divider" aria-hidden="true" />
          <button
            type="button"
            class={`wb-btn-ghost wb-drawer-toggle ${drawerOpen() ? 'is-active' : ''}`}
            aria-pressed={drawerOpen()}
            title={drawerOpen() ? tr('shell.drawer.hide') : tr('shell.drawer.show')}
            onClick={() => props.ctx.ui.setDrawerOpen(!drawerOpen())}
          >
            ◧ {tr('shell.drawer')}
          </button>
          <SlotOutlet name="header.left" ctx={props.ctx} />
        </div>

        <nav class="wb-mode-tabs" aria-label={tr('shell.nav.aria')}>
          <For each={viewIds()}>
            {(viewId) => {
              const def = () => getView(viewId);
              const badgeVal = () => {
                // Track plugins list reactively so plugin count badges update live
                plugins();
                return def()?.badge?.();
              };
              const isFloating = () => floatingViews().some((f) => f.viewId === viewId);
              return (
                <Show when={def()}>
                  {(v) => (
                    <div class="wb-nav-item">
                      <button
                        type="button"
                        class={activeViewId() === viewId ? 'is-active' : ''}
                        onClick={() => props.ctx.ui.setActiveView(viewId)}
                      >
                        <span>{tOr(`view.${v().id}`, v().title)}</span>
                        <Show when={badgeVal() !== undefined}>
                          <span class="wb-nav-badge">{badgeVal()}</span>
                        </Show>
                        <Show when={isFloating()}>
                          <span class="wb-nav-float-dot" title={tr('shell.nav.floatingDot')} />
                        </Show>
                      </button>
                    </div>
                  )}
                </Show>
              );
            }}
          </For>
        </nav>

        <div class="wb-header-right">
          <SlotOutlet name="header.metrics" ctx={props.ctx} class="wb-header-metrics" />

          <div class="wb-header-tools">
            <SlotOutlet name="header.actions" ctx={props.ctx} />

            <StableSelect
              class="wb-mini-select"
              title={tr('shell.theme.title')}
              ariaLabel={tr('shell.theme.title')}
              value={activeThemeId()}
              options={themeOptions()}
              onChange={(id) => props.ctx.ui.setTheme(id)}
            />

            <StableSelect
              class="wb-mini-select"
              title={tr('shell.lang.title')}
              ariaLabel={tr('shell.lang.title')}
              value={language()}
              options={languageOptions()}
              onChange={(code) => props.ctx.ui.setLanguage(code)}
            />

            <div class="wb-segmented" title={tr('shell.scheme.title')}>
              <button
                type="button"
                class={colorScheme() === 'system' ? 'is-active' : ''}
                onClick={() => props.ctx.ui.setColorScheme('system')}
              >
                {tr('shell.scheme.system')}
              </button>
              <button
                type="button"
                class={colorScheme() === 'light' ? 'is-active' : ''}
                onClick={() => props.ctx.ui.setColorScheme('light')}
              >
                {tr('shell.scheme.light')}
              </button>
              <button
                type="button"
                class={colorScheme() === 'dark' ? 'is-active' : ''}
                onClick={() => props.ctx.ui.setColorScheme('dark')}
              >
                {tr('shell.scheme.dark')}
              </button>
            </div>

            <button
              type="button"
              class={`wb-btn-ghost ${confirmReset() ? 'is-danger-solid' : ''}`}
              title={tr('shell.reset.title')}
              onClick={() => void handleResetClick()}
            >
              {confirmReset() ? tr('shell.reset.confirm') : tr('shell.reset')}
            </button>
          </div>
        </div>
      </header>

      <main class="wb-main">
        <div class={`wb-body-layout ${drawerOpen() ? 'has-drawer' : ''}`}>
          {/* Global collapsible source drawer available across all top-level views */}
          <div class="wb-drawer-slot" style={{ display: drawerOpen() ? 'block' : 'none' }}>
            <SourceDrawer ctx={props.ctx} />
          </div>

          <div class="wb-stage-column">
            <For each={viewIds()}>
              {(viewId) => (
                <ViewHostPane
                  viewId={viewId}
                  active={activeViewId() === viewId}
                  ctx={props.ctx}
                />
              )}
            </For>
          </div>
        </div>
      </main>

      <footer class="wb-footer">
        <span>{tr('shell.footer')}</span>
        <SlotOutlet name="statusbar.right" ctx={props.ctx} />
      </footer>

      {/* Independent Floating Views Overlay Layer (never mixed into canvas widget grid) */}
      <For each={floatingIds()}>
        {(viewId) => <FloatingViewWindow viewId={viewId} ctx={props.ctx} />}
      </For>

      <PluginDocsModal ctx={props.ctx} />
      <NodeConfigModal ctx={props.ctx} />
      <NodeRoutingModal ctx={props.ctx} />
    </div>
  );
}
