import { createMemo, For, onCleanup, onMount, Show } from 'solid-js';
import type { PluginContext, PortSpec } from '@workbench/sdk';
import { useI18n, useSdkSignal } from '@workbench/ui-solid';

interface InlineToken {
  kind: 'text' | 'code' | 'strong';
  text: string;
}

function tokenizeInline(line: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', text: line.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('`')) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else {
      tokens.push({ kind: 'strong', text: raw.slice(2, -2) });
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < line.length) {
    tokens.push({ kind: 'text', text: line.slice(lastIndex) });
  }
  return tokens;
}

function InlineRichText(props: { text: string }) {
  const tokens = createMemo(() => tokenizeInline(props.text));
  return (
    <>
      <For each={tokens()}>
        {(tok) =>
          tok.kind === 'code' ? (
            <code class="wb-inline-code">{tok.text}</code>
          ) : tok.kind === 'strong' ? (
            <strong>{tok.text}</strong>
          ) : (
            <>{tok.text}</>
          )
        }
      </For>
    </>
  );
}

function UsageDocRenderer(props: { text: string }) {
  const lines = createMemo(() => props.text.split('\n').map((l) => l.trim()).filter(Boolean));
  return (
    <div class="wb-doc-usage">
      <For each={lines()}>
        {(line) => {
          if (line.startsWith('### ')) {
            return <h5>{line.slice(4)}</h5>;
          }
          if (line.startsWith('- ')) {
            return (
              <div class="wb-doc-li">
                <span class="wb-doc-bullet">•</span>
                <span><InlineRichText text={line.slice(2)} /></span>
              </div>
            );
          }
          const numMatch = line.match(/^(\d+\.)\s+(.*)$/);
          if (numMatch) {
            return (
              <div class="wb-doc-li">
                <span class="wb-doc-num">{numMatch[1]}</span>
                <span><InlineRichText text={numMatch[2]} /></span>
              </div>
            );
          }
          return (
            <p class="wb-doc-p">
              <InlineRichText text={line} />
            </p>
          );
        }}
      </For>
    </div>
  );
}

function PortsTable(props: {
  ctx: PluginContext;
  title: string;
  subtitle?: string;
  nodeType?: string;
  ports: readonly PortSpec[];
}) {
  const { tx, tOr } = useI18n(props.ctx);
  return (
    <div class="wb-doc-spec-block">
      <div class="wb-doc-spec-head">
        <strong>{props.title}</strong>
        <Show when={props.subtitle}>
          <span class="wb-muted wb-mono">{props.subtitle}</span>
        </Show>
      </div>
      <Show
        when={props.ports.length > 0}
        fallback={<p class="wb-muted">{tx('无数据流端口（纯界面 / 管理类扩展）', 'No dataflow ports (UI / management extension)')}</p>}
      >
        <table class="wb-table">
          <thead>
            <tr>
              <th>{tx('端口', 'Port')}</th>
              <th>{tx('方向', 'Dir')}</th>
              <th>{tx('数据类型', 'Kinds')}</th>
              <th>{tx('说明', 'Description')}</th>
            </tr>
          </thead>
          <tbody>
            <For each={props.ports}>
              {(p) => (
                <tr>
                  <td>
                    <strong>{props.nodeType ? tOr(`port.${props.nodeType}.${p.id}`, p.label) : p.label}</strong>
                    <div class="wb-muted wb-mono">{p.id}</div>
                  </td>
                  <td>
                    <span class={`wb-dir-tag ${p.direction === 'in' ? 'dir-rx' : 'dir-tx'}`}>
                      {p.direction.toUpperCase()}
                    </span>
                  </td>
                  <td class="wb-mono">{p.kinds.join(' / ')}</td>
                  <td>
                    <span>{props.nodeType && p.description ? tOr(`portDesc.${props.nodeType}.${p.id}`, p.description) : (p.description ?? '—')}</span>
                    <Show when={p.allowLoopback}>
                      <span class="wb-badge is-ext" style={{ 'margin-left': '6px' }}>{tx('允许回环', 'Loopback OK')}</span>
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </Show>
    </div>
  );
}

export function PluginDocsModal(props: { ctx: PluginContext }) {
  const activeId = useSdkSignal(props.ctx.ui.activeDocPluginId);
  const plugins = useSdkSignal(props.ctx.plugins.plugins);
  const { tx, tOr, label } = useI18n(props.ctx);

  const record = createMemo(() => {
    const id = activeId();
    return id ? plugins().find((p) => p.manifest.id === id) : undefined;
  });

  const introspection = createMemo(() => {
    const id = activeId();
    // Re-evaluate when plugins list status changes (e.g. enabled/disabled)
    plugins();
    return id ? props.ctx.plugins.inspect(id) : undefined;
  });

  const copySnippet = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      props.ctx.ui.showToast(tx('示例内容已复制到剪贴板', 'Copied snippet to clipboard'));
    } catch {
      props.ctx.ui.showToast(tx('复制失败', 'Copy failed'), true);
    }
  };

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeId()) {
        props.ctx.ui.closePluginDocs();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  return (
    <Show when={record()}>
      {(rec) => {
        const docs = () => rec().manifest.docs;
        const spec = () => introspection();
        return (
          <div
            class="wb-doc-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={`${tOr(`pluginName.${rec().manifest.id}`, rec().manifest.name)} ${tx('插件说明', 'Plugin Docs')}`}
            onClick={(e) => {
              if (e.target === e.currentTarget) props.ctx.ui.closePluginDocs();
            }}
          >
            <article class="wb-doc-drawer wb-panel">
              <header class="wb-doc-header">
                <div class="wb-doc-title-group">
                  <div class="wb-plugin-title-row">
                    <h2>{tOr(`pluginName.${rec().manifest.id}`, rec().manifest.name)}</h2>
                    <span class={`wb-badge ${rec().source === 'builtin' ? '' : 'is-ext'}`}>
                      {rec().source === 'builtin'
                        ? tx('内置', 'Built-in')
                        : rec().source === 'url'
                          ? tx('外部 URL', 'External URL')
                          : tx('外部文件', 'External File')}
                    </span>
                    <span class="wb-badge wb-mono">{rec().manifest.runtime}</span>
                    <span class="wb-badge wb-mono">v{rec().manifest.version}</span>
                    <span class={`wb-status-pill ${rec().status === 'active' ? 'state-running' : ''}`}>
                      {rec().status === 'active'
                        ? tx('已启用', 'Active')
                        : rec().status === 'error'
                          ? tx('异常', 'Error')
                          : tx('已停用', 'Disabled')}
                    </span>
                  </div>
                  <div class="wb-muted wb-mono">{rec().manifest.id}</div>
                </div>
                <button
                  type="button"
                  class="wb-btn-ghost"
                  aria-label={tx('关闭说明', 'Close docs')}
                  onClick={() => props.ctx.ui.closePluginDocs()}
                >
                  {tx('关闭 (ESC)', 'Close (ESC)')}
                </button>
              </header>

              <div class="wb-doc-body">
                <p class="wb-doc-summary">
                  {tOr(`pluginSummary.${rec().manifest.id}`, docs()?.summary ?? rec().manifest.description ?? tx('暂无概述。', 'No summary provided.'))}
                </p>

                <Show when={(spec()?.capabilities.length ?? 0) > 0}>
                  <section class="wb-doc-section">
                    <h4>{tx('运行时与硬件能力检测', 'Runtime & Hardware Capabilities')}</h4>
                    <div class="wb-cap-list">
                      <For each={spec()?.capabilities ?? []}>
                        {(cap) => (
                          <div class={`wb-cap-item cap-${cap.status}`}>
                            <div class="wb-cap-head">
                              <strong>
                                {cap.status === 'supported' ? '✅' : cap.status === 'degraded' ? '⚠️' : '❌'} {cap.label}
                              </strong>
                              <span class="wb-badge">
                                {cap.requirement === 'required' ? tx('必需', 'Required') : tx('可选加速', 'Optional')}
                              </span>
                            </div>
                            <span class="wb-muted">{cap.detail}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>

                <Show when={docs()?.usage}>
                  {(usage) => (
                    <section class="wb-doc-section">
                      <h4>{tx('使用指南', 'Usage Guide')}</h4>
                      <UsageDocRenderer text={usage()} />
                    </section>
                  )}
                </Show>

                <Show when={docs()?.protocol}>
                  {(proto) => (
                    <section class="wb-doc-section">
                      <div class="wb-doc-section-row">
                        <h4>{tx('数据格式与协议结构', 'Data Format & Protocol')}</h4>
                        <button type="button" class="wb-btn-ghost" onClick={() => void copySnippet(proto())}>
                          {tx('复制协议说明', 'Copy Protocol')}
                        </button>
                      </div>
                      <pre class="wb-doc-code">{proto()}</pre>
                    </section>
                  )}
                </Show>

                <section class="wb-doc-section">
                  <h4>{tx('自动提取的接口与扩展点（实时自省）', 'Contributed Interfaces & Extension Points (Live Introspection)')}</h4>

                  <Show when={(spec()?.nodes.length ?? 0) > 0}>
                    <For each={spec()?.nodes ?? []}>
                      {(nodeDef) => (
                        <PortsTable
                          ctx={props.ctx}
                          title={`${tx('节点', 'Node')} · ${tOr(`nodeDef.${nodeDef.type}`, label(nodeDef.title))}`}
                          subtitle={`${nodeDef.type} (${nodeDef.category})`}
                          nodeType={nodeDef.type}
                          ports={nodeDef.ports}
                        />
                      )}
                    </For>
                  </Show>

                  <Show when={(spec()?.widgets.length ?? 0) > 0}>
                    <For each={spec()?.widgets ?? []}>
                      {(widgetDef) => (
                        <PortsTable
                          ctx={props.ctx}
                          title={`${tx('控件', 'Widget')} · ${tOr(`widgetDef.${widgetDef.type}`, label(widgetDef.title))}`}
                          subtitle={`widget.${widgetDef.type} · ${widgetDef.renderSurface}`}
                          nodeType={`widget.${widgetDef.type}`}
                          ports={widgetDef.ports}
                        />
                      )}
                    </For>
                  </Show>

                  <Show when={(spec()?.views.length ?? 0) > 0}>
                    <div class="wb-doc-chips-row">
                      <span class="wb-muted">{tx('贡献顶层视图：', 'Views: ')}</span>
                      <For each={spec()?.views ?? []}>
                        {(v) => (
                          <span class="wb-badge is-ext">
                            {tOr(`view.${v.id}`, v.title)} ({v.id}{v.supportsFloating ? tx(' · 支持悬浮', ' · Floating') : ''})
                          </span>
                        )}
                      </For>
                    </div>
                  </Show>

                  <Show when={(spec()?.themes.length ?? 0) > 0}>
                    <div class="wb-doc-chips-row">
                      <span class="wb-muted">{tx('贡献主题：', 'Themes: ')}</span>
                      <For each={spec()?.themes ?? []}>
                        {(t) => <span class="wb-badge">{tOr(`theme.${t.id}`, t.name)} ({t.id})</span>}
                      </For>
                    </div>
                  </Show>

                  <Show when={(spec()?.shells.length ?? 0) > 0}>
                    <div class="wb-doc-chips-row">
                      <span class="wb-muted">{tx('声明插槽：', 'Declared Slots: ')}</span>
                      <For each={spec()?.shells.flatMap((s) => s.declaredSlots) ?? []}>
                        {(slot) => <span class="wb-badge wb-mono">{slot}</span>}
                      </For>
                    </div>
                  </Show>

                  <Show when={(spec()?.slots.length ?? 0) > 0}>
                    <div class="wb-doc-chips-row">
                      <span class="wb-muted">{tx('注入插槽：', 'Injected Slots: ')}</span>
                      <For each={spec()?.slots ?? []}>
                        {(s) => <span class="wb-badge wb-mono">{s.slot}</span>}
                      </For>
                    </div>
                  </Show>
                </section>

                <Show when={(docs()?.examples?.length ?? 0) > 0}>
                  <section class="wb-doc-section">
                    <h4>{tx('实战示例', 'Examples')}</h4>
                    <div class="wb-doc-examples">
                      <For each={docs()?.examples ?? []}>
                        {(ex) => (
                          <div class="wb-doc-example-card">
                            <div class="wb-doc-section-row">
                              <strong>{ex.title}</strong>
                              <Show when={ex.snippet}>
                                {(code) => (
                                  <button type="button" class="wb-btn-ghost" onClick={() => void copySnippet(code())}>
                                    {tx('复制片段', 'Copy Snippet')}
                                  </button>
                                )}
                              </Show>
                            </div>
                            <p class="wb-muted"><InlineRichText text={ex.description} /></p>
                            <Show when={ex.snippet}>
                              {(code) => <pre class="wb-doc-code">{code()}</pre>}
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>

                <Show when={(docs()?.notes?.length ?? 0) > 0}>
                  <section class="wb-doc-section">
                    <h4>{tx('注意事项', 'Notes')}</h4>
                    <ul class="wb-doc-notes">
                      <For each={docs()?.notes ?? []}>
                        {(note) => <li><InlineRichText text={note} /></li>}
                      </For>
                    </ul>
                  </section>
                </Show>
              </div>
            </article>
          </div>
        );
      }}
    </Show>
  );
}
