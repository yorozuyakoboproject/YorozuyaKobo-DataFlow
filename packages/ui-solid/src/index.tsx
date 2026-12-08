import { createEffect, createSignal as createSolidSignal, For, onCleanup, type Accessor, type Component } from 'solid-js';
import { render } from 'solid-js/web';
import {
  isEnglishLang,
  localizeKnownText,
  translateOr,
  untrack,
  type MountFn,
  type PluginContext,
  type ReadonlySignal,
} from '@workbench/sdk';

export function mountSolid<TProps extends Record<string, any>>(
  Comp: Component<TProps>,
): MountFn<TProps> {
  return (container, props) => {
    container.replaceChildren();
    return untrack(() => render(() => Comp(props), container));
  };
}

export function useSdkSignal<T>(sdkSignal: ReadonlySignal<T>): Accessor<T> {
  const [value, setValue] = createSolidSignal<T>(untrack(() => sdkSignal()));
  const unsub = sdkSignal.subscribe((next) => {
    setValue(() => next);
  });
  onCleanup(unsub);
  return value;
}

export function useI18n(ctx: Pick<PluginContext, 'ui'>) {
  const lang = useSdkSignal(ctx.ui.language);
  return {
    lang,
    isEn: () => isEnglishLang(lang()),
    t: (key: string, ...args: unknown[]) => {
      lang();
      return ctx.ui.t(key, ...args);
    },
    tOr: (key: string, fallback: string, ...args: unknown[]) => {
      lang();
      return translateOr(ctx.ui, key, fallback, ...args);
    },
    label: (text: string | undefined) => {
      lang();
      return localizeKnownText(ctx.ui, text);
    },
    tx: (zh: string, en: string) => (isEnglishLang(lang()) ? en : zh),
  };
}

export interface SelectOption {
  value: string;
  label: string;
}

/**
 * Reliable controlled <select> for SolidJS:
 * Keeps DOM <option> elements keyed by primitive option value strings and
 * explicitly synchronizes el.value after options update so selections never
 * drop or reset when reactive lists change.
 */
export function StableSelect(props: {
  value: string;
  options: readonly SelectOption[];
  onChange: (value: string) => void;
  class?: string;
  title?: string;
  ariaLabel?: string;
}) {
  let selectEl: HTMLSelectElement | undefined;

  const optionIds = () => props.options.map((o) => o.value);
  const labelOf = (val: string) => props.options.find((o) => o.value === val)?.label ?? val;

  createEffect(() => {
    const val = props.value;
    // Track option list changes so DOM value syncs right after options mount/update
    props.options.length;
    if (selectEl && selectEl.value !== val) {
      selectEl.value = val;
    }
  });

  return (
    <select
      ref={selectEl}
      class={props.class}
      title={props.title}
      aria-label={props.ariaLabel}
      value={props.value}
      onChange={(e) => props.onChange(e.currentTarget.value)}
    >
      <For each={optionIds()}>
        {(val) => (
          <option value={val} selected={props.value === val}>
            {labelOf(val)}
          </option>
        )}
      </For>
    </select>
  );
}
