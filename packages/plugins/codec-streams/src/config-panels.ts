import { isEnglishLang, type Disposable, type NodeRuntimeStatus, type PluginContext, type ReadonlySignal } from '@workbench/sdk';
import {
  computeCustomFrameLayout,
  CUSTOM_FRAME_PRESETS,
  FIELD_TYPE_OPTIONS,
  generateCustomFrameCStruct,
  type BinaryFrameConfig,
  type CustomChecksumMode,
  type CustomFieldSpec,
  type CustomFieldType,
} from './custom-frame.js';

export interface CsvTextConfig {
  delimiter: 'comma' | 'whitespace' | 'semicolon';
  prefixFilter: string;
}

export interface CommandTemplateConfig {
  mode: 'text' | 'hex';
  template: string;
}

interface PanelProps<TConfig> {
  nodeId: string;
  config: ReadonlySignal<TConfig>;
  status: ReadonlySignal<NodeRuntimeStatus>;
  updateConfig: (patch: Partial<TConfig>) => void;
  invoke: (action: string, payload?: unknown) => Promise<unknown>;
  ctx: PluginContext;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Pure framework-agnostic DOM configuration panel for the unified Binary Frame Codec.
 */
export function mountBinaryFrameConfigPanel(
  container: HTMLElement,
  props: PanelProps<BinaryFrameConfig>,
): Disposable {
  container.replaceChildren();
  const root = el('div', 'wb-node-cfg-form');

  // 1. Preset quick-fill bar
  const presetSec = el('div', 'wb-cfg-section');
  const presetLbl = el('label', 'wb-cfg-label', '常用协议模板（一键套用）');
  presetSec.append(presetLbl);
  const presetRow = el('div', 'wb-cfg-preset-row');
  for (const preset of CUSTOM_FRAME_PRESETS) {
    const btn = el('button', 'wb-btn-secondary', preset.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      props.updateConfig(structuredClone(preset.config));
      const en = isEnglishLang(props.ctx.ui.language());
      props.ctx.ui.showToast(en ? `Applied template: ${preset.label}` : `已套用模板：${preset.label}`);
    });
    presetRow.append(btn);
  }
  presetSec.append(presetRow);
  root.append(presetSec);

  // 2. Framing header/tail/endian/checksum controls
  const grid = el('div', 'wb-cfg-grid');

  const headerWrap = el('label', 'wb-field');
  const headerLbl = el('span', undefined, '帧头 Hex（可留空）');
  headerWrap.append(headerLbl);
  const headerInput = el('input');
  headerInput.type = 'text';
  headerInput.placeholder = '例如 AA 55';
  headerInput.className = 'wb-mono';
  headerInput.addEventListener('input', () => {
    props.updateConfig({ headerHex: headerInput.value });
  });
  headerWrap.append(headerInput);
  grid.append(headerWrap);

  const tailWrap = el('label', 'wb-field');
  const tailLbl = el('span', undefined, '帧尾 Hex（可留空按定长）');
  tailWrap.append(tailLbl);
  const tailInput = el('input');
  tailInput.type = 'text';
  tailInput.placeholder = '例如 00 00 80 7F 或 0D 0A';
  tailInput.className = 'wb-mono';
  tailInput.addEventListener('input', () => {
    props.updateConfig({ tailHex: tailInput.value });
  });
  tailWrap.append(tailInput);
  grid.append(tailWrap);

  const endianWrap = el('label', 'wb-field');
  const endianLbl = el('span', undefined, '字节序');
  endianWrap.append(endianLbl);
  const endianSelect = el('select');
  endianSelect.innerHTML = '<option value="le">小端 (Little-Endian)</option><option value="be">大端 (Big-Endian)</option>';
  endianSelect.addEventListener('change', () => {
    props.updateConfig({ endian: endianSelect.value as 'le' | 'be' });
  });
  endianWrap.append(endianSelect);
  grid.append(endianWrap);

  const checkWrap = el('label', 'wb-field');
  const checkLbl = el('span', undefined, '校验方式');
  checkWrap.append(checkLbl);
  const checkSelect = el('select');
  checkSelect.innerHTML = [
    '<option value="none">无校验</option>',
    '<option value="sum8">Sum8 (累加和 1B)</option>',
    '<option value="xor8">XOR8 (异或 1B)</option>',
    '<option value="crc16-ccitt">CRC16-CCITT (2B)</option>',
  ].join('');
  checkSelect.addEventListener('change', () => {
    props.updateConfig({ checksum: checkSelect.value as CustomChecksumMode });
  });
  checkWrap.append(checkSelect);
  grid.append(checkWrap);

  root.append(grid);

  const checkScopeLabel = el('label', 'wb-inline-check');
  const checkScopeBox = el('input');
  checkScopeBox.type = 'checkbox';
  checkScopeBox.addEventListener('change', () => {
    props.updateConfig({ checksumIncludesHeader: checkScopeBox.checked });
  });
  const checkScopeText = el('span', undefined, '校验计算包含帧头字节（否则仅校验字段载荷）');
  checkScopeLabel.append(checkScopeBox, checkScopeText);
  root.append(checkScopeLabel);

  // 3. Fields list
  const fieldsSec = el('div', 'wb-cfg-section');
  const fieldsHead = el('div', 'wb-cfg-row-between');
  const fieldsLbl = el('label', 'wb-cfg-label', '通道字段定义（按字节顺序）');
  fieldsHead.append(fieldsLbl);
  const addFieldBtn = el('button', 'wb-btn-secondary', '+ 添加字段');
  addFieldBtn.type = 'button';
  addFieldBtn.addEventListener('click', () => {
    const cur = props.config();
    const nextIdx = cur.fields.length;
    const nextFields: CustomFieldSpec[] = [
      ...cur.fields,
      { name: `ch${nextIdx}`, type: 'f32', scale: 1, offset: 0 },
    ];
    props.updateConfig({ fields: nextFields });
  });
  fieldsHead.append(addFieldBtn);
  fieldsSec.append(fieldsHead);

  const fieldsList = el('div', 'wb-cfg-fields-list');
  fieldsSec.append(fieldsList);
  root.append(fieldsSec);

  const summaryBox = el('div', 'wb-cfg-summary wb-mono');
  const errorBox = el('p', 'wb-inline-error');
  const previewPre = el('pre', 'wb-code-block');

  // Shared status & test-frame action row
  const actionRow = el('div', 'wb-cfg-row-between');
  const statusSpan = el('span', 'wb-muted wb-mono');
  const testBtns = el('div', 'wb-card-actions');
  const testBtn = el('button', 'wb-btn-primary', '注入 60 帧测试波形');
  testBtn.type = 'button';
  testBtn.addEventListener('click', () => {
    void props.invoke('emitTestBurst', 60).then(() => {
      const en = isEnglishLang(props.ctx.ui.language());
      props.ctx.ui.showToast(
        en ? 'Encoded and injected 60 test frames' : '已按当前二进制协议编码并注入 60 帧测试数据',
      );
    }).catch((err) => {
      props.ctx.ui.showToast(err instanceof Error ? err.message : String(err), true);
    });
  });
  const resetStatsBtn = el('button', 'wb-btn-ghost', '清零统计');
  resetStatsBtn.type = 'button';
  resetStatsBtn.addEventListener('click', () => {
    void props.invoke('resetParser');
  });
  testBtns.append(resetStatsBtn, testBtn);
  actionRow.append(statusSpan, testBtns);

  root.append(summaryBox, errorBox, actionRow, previewPre);
  container.append(root);

  let renderedFieldSignature = '';

  const rebuildFieldRows = (fields: CustomFieldSpec[]) => {
    fieldsList.replaceChildren();
    fields.forEach((field, idx) => {
      const row = el('div', 'wb-cfg-field-row');

      const nameIn = el('input');
      nameIn.type = 'text';
      nameIn.value = field.name;
      nameIn.placeholder = `ch${idx}`;
      nameIn.title = '通道名称';
      nameIn.addEventListener('change', () => {
        const next = props.config().fields.map((f, i) => (i === idx ? { ...f, name: nameIn.value.trim() || `ch${i}` } : f));
        props.updateConfig({ fields: next });
      });

      const typeSel = el('select');
      typeSel.title = '数据类型';
      for (const opt of FIELD_TYPE_OPTIONS) {
        const o = document.createElement('option');
        o.value = opt.value;
        o.textContent = opt.label;
        if (opt.value === field.type) o.selected = true;
        typeSel.append(o);
      }
      typeSel.addEventListener('change', () => {
        const next = props.config().fields.map((f, i) => (i === idx ? { ...f, type: typeSel.value as CustomFieldType } : f));
        props.updateConfig({ fields: next });
      });

      const scaleIn = el('input');
      scaleIn.type = 'number';
      scaleIn.step = 'any';
      scaleIn.value = String(field.scale);
      scaleIn.title = '缩放系数 scale（物理值 = raw × scale + offset）';
      scaleIn.placeholder = 'scale';
      scaleIn.addEventListener('change', () => {
        const v = Number(scaleIn.value);
        const next = props.config().fields.map((f, i) => (i === idx ? { ...f, scale: Number.isFinite(v) ? v : 1 } : f));
        props.updateConfig({ fields: next });
      });

      const offsetIn = el('input');
      offsetIn.type = 'number';
      offsetIn.step = 'any';
      offsetIn.value = String(field.offset);
      offsetIn.title = '偏移 offset';
      offsetIn.placeholder = 'offset';
      offsetIn.addEventListener('change', () => {
        const v = Number(offsetIn.value);
        const next = props.config().fields.map((f, i) => (i === idx ? { ...f, offset: Number.isFinite(v) ? v : 0 } : f));
        props.updateConfig({ fields: next });
      });

      const delBtn = el('button', 'wb-icon-btn is-danger', '×');
      delBtn.type = 'button';
      delBtn.title = '删除字段';
      delBtn.disabled = fields.length <= 1;
      delBtn.addEventListener('click', () => {
        if (props.config().fields.length <= 1) return;
        const next = props.config().fields.filter((_, i) => i !== idx);
        props.updateConfig({ fields: next });
      });

      row.append(nameIn, typeSel, scaleIn, offsetIn, delBtn);
      fieldsList.append(row);
    });
  };

  const syncUi = () => {
    const en = isEnglishLang(props.ctx.ui.language());
    presetLbl.textContent = en ? 'Protocol Presets (One-Click)' : '常用协议模板（一键套用）';
    headerLbl.textContent = en ? 'Header Hex (optional)' : '帧头 Hex（可留空）';
    headerInput.placeholder = en ? 'e.g. AA 55' : '例如 AA 55';
    tailLbl.textContent = en ? 'Tail Hex (optional for fixed length)' : '帧尾 Hex（可留空按定长）';
    tailInput.placeholder = en ? 'e.g. 00 00 80 7F or 0D 0A' : '例如 00 00 80 7F 或 0D 0A';
    endianLbl.textContent = en ? 'Endianness' : '字节序';
    endianSelect.options[0].textContent = en ? 'Little-Endian' : '小端 (Little-Endian)';
    endianSelect.options[1].textContent = en ? 'Big-Endian' : '大端 (Big-Endian)';
    checkLbl.textContent = en ? 'Checksum' : '校验方式';
    checkSelect.options[0].textContent = en ? 'None' : '无校验';
    checkSelect.options[1].textContent = en ? 'Sum8 (1B)' : 'Sum8 (累加和 1B)';
    checkSelect.options[2].textContent = en ? 'XOR8 (1B)' : 'XOR8 (异或 1B)';
    checkSelect.options[3].textContent = 'CRC16-CCITT (2B)';
    checkScopeText.textContent = en
      ? 'Include header bytes in checksum (otherwise payload only)'
      : '校验计算包含帧头字节（否则仅校验字段载荷）';
    fieldsLbl.textContent = en ? 'Channel Fields (byte order)' : '通道字段定义（按字节顺序）';
    addFieldBtn.textContent = en ? '+ Add Field' : '+ 添加字段';
    testBtn.textContent = en ? 'Inject 60 Test Frames' : '注入 60 帧测试波形';
    resetStatsBtn.textContent = en ? 'Reset Stats' : '清零统计';

    const cfg = props.config();
    if (document.activeElement !== headerInput) headerInput.value = cfg.headerHex ?? '';
    if (document.activeElement !== tailInput) tailInput.value = cfg.tailHex ?? '';
    endianSelect.value = cfg.endian ?? 'le';
    checkSelect.value = cfg.checksum ?? 'none';
    checkScopeBox.checked = Boolean(cfg.checksumIncludesHeader);
    checkScopeLabel.style.display = cfg.checksum === 'none' ? 'none' : 'inline-flex';

    const sig = JSON.stringify(cfg.fields);
    if (sig !== renderedFieldSignature) {
      renderedFieldSignature = sig;
      rebuildFieldRows(cfg.fields);
    }

    const layout = computeCustomFrameLayout(cfg);
    if (layout.error) {
      summaryBox.textContent = en ? 'Incomplete configuration' : '配置不完整';
      errorBox.textContent = layout.error;
      errorBox.style.display = 'block';
    } else {
      errorBox.style.display = 'none';
      summaryBox.textContent = en
        ? `Frame ${layout.frameBytes} B = Header ${layout.header.byteLength}B + Payload ${layout.payloadBytes}B + Checksum ${layout.checksumBytes}B + Tail ${layout.tail.byteLength}B`
        : `单帧 ${layout.frameBytes} B = 帧头 ${layout.header.byteLength}B + 载荷 ${layout.payloadBytes}B + 校验 ${layout.checksumBytes}B + 帧尾 ${layout.tail.byteLength}B`;
    }
    previewPre.textContent = generateCustomFrameCStruct(cfg);

    const st = props.status();
    statusSpan.textContent = st.detail ? `${st.label ?? ''} · ${st.detail}` : (st.label ?? '');
  };

  syncUi();
  const u1 = props.config.subscribe(syncUi);
  const u2 = props.status.subscribe(syncUi);
  const u3 = props.ctx.ui.language.subscribe(syncUi);

  return () => {
    u1();
    u2();
    u3();
    container.replaceChildren();
  };
}

/**
 * Pure DOM configuration panel for CSV Text Frame Codec.
 */
export function mountCsvConfigPanel(
  container: HTMLElement,
  props: PanelProps<CsvTextConfig>,
): Disposable {
  container.replaceChildren();
  const root = el('div', 'wb-node-cfg-form');

  const delimWrap = el('label', 'wb-field');
  const delimLbl = el('span', undefined, '数值分隔符');
  delimWrap.append(delimLbl);
  const delimSel = el('select');
  delimSel.innerHTML = [
    '<option value="comma">逗号 (,)</option>',
    '<option value="whitespace">空格 / Tab</option>',
    '<option value="semicolon">分号 (;)</option>',
  ].join('');
  delimSel.addEventListener('change', () => {
    props.updateConfig({ delimiter: delimSel.value as CsvTextConfig['delimiter'] });
  });
  delimWrap.append(delimSel);

  const prefixWrap = el('label', 'wb-field');
  const prefixLbl = el('span', undefined, '前缀过滤（可选，如 imu 表示只解析 imu:1.2,3.4）');
  prefixWrap.append(prefixLbl);
  const prefixIn = el('input');
  prefixIn.type = 'text';
  prefixIn.placeholder = '留空表示解析所有数值行';
  prefixIn.className = 'wb-mono';
  prefixIn.addEventListener('input', () => {
    props.updateConfig({ prefixFilter: prefixIn.value });
  });
  prefixWrap.append(prefixIn);

  const hint = el(
    'p',
    'wb-muted',
    '流式按换行符切分 UTF-8 文本，自动兼容带标签行（如 sensor:1.2,3.4\\n）与纯数值行。',
  );

  root.append(delimWrap, prefixWrap, hint);
  container.append(root);

  const syncUi = () => {
    const en = isEnglishLang(props.ctx.ui.language());
    delimLbl.textContent = en ? 'Value Delimiter' : '数值分隔符';
    delimSel.options[0].textContent = en ? 'Comma (,)' : '逗号 (,)';
    delimSel.options[1].textContent = en ? 'Space / Tab' : '空格 / Tab';
    delimSel.options[2].textContent = en ? 'Semicolon (;)' : '分号 (;)';
    prefixLbl.textContent = en
      ? 'Prefix Filter (optional, e.g. imu parses imu:1.2,3.4 only)'
      : '前缀过滤（可选，如 imu 表示只解析 imu:1.2,3.4）';
    prefixIn.placeholder = en ? 'Leave blank to parse all numeric lines' : '留空表示解析所有数值行';
    hint.textContent = en
      ? 'Splits UTF-8 text by newline, supporting labeled lines (e.g. sensor:1.2,3.4\\n) and plain numeric lines.'
      : '流式按换行符切分 UTF-8 文本，自动兼容带标签行（如 sensor:1.2,3.4\\n）与纯数值行。';
    const cfg = props.config();
    delimSel.value = cfg.delimiter ?? 'comma';
    if (document.activeElement !== prefixIn) prefixIn.value = cfg.prefixFilter ?? '';
  };

  syncUi();
  const unsub = props.config.subscribe(syncUi);
  const unsubLang = props.ctx.ui.language.subscribe(syncUi);
  return () => {
    unsub();
    unsubLang();
    container.replaceChildren();
  };
}

/**
 * Pure DOM configuration panel for Command Template Encoder.
 */
export function mountCommandTemplateConfigPanel(
  container: HTMLElement,
  props: PanelProps<CommandTemplateConfig>,
): Disposable {
  container.replaceChildren();
  const root = el('div', 'wb-node-cfg-form');

  const modeWrap = el('label', 'wb-field');
  const modeLbl = el('span', undefined, '输出格式');
  modeWrap.append(modeLbl);
  const modeSel = el('select');
  modeSel.innerHTML = '<option value="text">文本字符串 (UTF-8)</option><option value="hex">HEX 二进制字节</option>';
  modeSel.addEventListener('change', () => {
    props.updateConfig({ mode: modeSel.value as 'text' | 'hex' });
  });
  modeWrap.append(modeSel);

  const tplWrap = el('label', 'wb-field');
  const tplLbl = el('span', undefined, '指令模板（支持 {name}、{value} 占位符）');
  tplWrap.append(tplLbl);
  const tplIn = el('input');
  tplIn.type = 'text';
  tplIn.className = 'wb-mono';
  tplIn.placeholder = '{name}={value}\\n';
  tplIn.addEventListener('input', () => {
    // Allow users to type literal \n and \r cleanly
    const raw = tplIn.value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
    props.updateConfig({ template: raw });
  });
  tplWrap.append(tplIn);

  const preview = el('pre', 'wb-code-block');

  root.append(modeWrap, tplWrap, preview);
  container.append(root);

  const syncUi = () => {
    const en = isEnglishLang(props.ctx.ui.language());
    modeLbl.textContent = en ? 'Output Format' : '输出格式';
    modeSel.options[0].textContent = en ? 'Text String (UTF-8)' : '文本字符串 (UTF-8)';
    modeSel.options[1].textContent = en ? 'HEX Binary Bytes' : 'HEX 二进制字节';
    tplLbl.textContent = en
      ? 'Command Template (supports {name}, {value} placeholders)'
      : '指令模板（支持 {name}、{value} 占位符）';
    const cfg = props.config();
    modeSel.value = cfg.mode ?? 'text';
    const escaped = (cfg.template ?? '').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
    if (document.activeElement !== tplIn) tplIn.value = escaped;
    const sample = (cfg.template ?? '').replace(/\{(\w+)\}/g, (_, k) =>
      k === 'name' ? 'amplitude' : k === 'value' ? '2.5' : '',
    );
    preview.textContent = en
      ? `Preview ({ name: "amplitude", value: 2.5 }):\n${JSON.stringify(sample)}`
      : `预览 ({ name: "amplitude", value: 2.5 }):\n${JSON.stringify(sample)}`;
  };

  syncUi();
  const unsub = props.config.subscribe(syncUi);
  const unsubLang = props.ctx.ui.language.subscribe(syncUi);
  return () => {
    unsub();
    unsubLang();
    container.replaceChildren();
  };
}
