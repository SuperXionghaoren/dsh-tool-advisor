/**
 * dsh-tool-advisor — 客户端半：在输入框底部工具栏放一个「顾问」按钮，
 * 与「访问模式」「模型」同一排（DSH 的 `conversation.input.right` 插槽，kind:'list'）。
 *
 * 为什么不放进模型菜单（`conversation.input.model.options`）：
 *   · 该槽是 list 类型，注册必须带 options.id（否则 slots.register 直接抛错，且被 Cordis 吞掉）；
 *   · 本机启用的 dsh-claude-style 皮肤接管了该槽，并用白名单 `new Set(["agent-team"])`
 *     只放行它自己那一行，其它插件一律被过滤；其 openPane 也是空操作（"pluginPaneUnsupported"）。
 *   所以走 input.right：不受白名单影响，视觉上仍与模型选择并排。
 *
 * 结构与 MiniMax Code 的 /advisor 菜单一致：
 *   「顾问 · <当前顾问或 Off>」按钮 → 自管理浮层：Off + 各 provider 分组的模型列表。
 *
 * 数据通路（零 typert）：
 *   · 模型目录：`ctx.modelDirectories.directoryFor(sessionId).store` —— 与模型选择器同源。
 *   · 顾问配置：插件自建端点 `GET/POST /api/dsh-tool-advisor-config`（Host 半注册），
 *     状态落在 `$DSH_HOME/storages/dsh-tool-advisor/config.json`，工具每次调用读它。
 *     不走 ctx.remote.settings：DSHM 把用户 bundle 延迟挂载时，settings 命名空间为空
 *     （实测 describe() 返回 0 个 namespace），读写都不可用。
 *
 * 产物格式：`window.__ModuleLoader__.load({ id, factory })`，内部 CommonJS，导出 apply/inject。
 * 用 React.createElement 而非 JSX（无构建环境可手写）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-tool-advisor',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const useEffect = React.useEffect;
    const useState = React.useState;
    const useSyncExternalStore = React.useSyncExternalStore;
    const useCallback = React.useCallback;

    /** 本插件的 settings 命名空间 = profile 里的行 id；根面板那一行的 data 标记也用它。 */
    const NS = 'tool-advisor';

    const inject = ['slots', 'modelDirectories', 'locale'];

    // ── 文案（不走 ctx.locale 注册，自带最小字典，避免依赖注入顺序）──────────────────
    const STRINGS = {
      zh: { title: '顾问', off: '关闭', unavailable: '不可用', empty: '没有可选的顾问模型', unconfigured: '未配置', noNs: '读不到本插件的配置命名空间', effort: '思考强度', defaultEffort: '默认', modeTitle: '审阅模式', modeTool: '关键节点（主模型决定何时问）', modeProactive: '主动模式（每 N 步自动审阅）', stepsTitle: '审阅间隔（assistant 步）' },
      en: { title: 'Advisor', off: 'Off', unavailable: 'unavailable', empty: 'No advisor model available', modeTitle: 'Review mode', modeTool: 'Key moments (main model decides)', modeProactive: 'Proactive (review every N steps)', stepsTitle: 'Interval (assistant steps)' },
    };
    function translatorFor(locale) {
      const lang = typeof locale === 'string' && locale ? locale.split('-')[0] : 'en';
      const table = STRINGS[lang] ?? STRINGS.en;
      return (key) => table[key] ?? STRINGS.en[key] ?? key;
    }

    // ── 纯函数 ─────────────────────────────────────────────────────────────────────────
    /** 从 /api/dsh-tool-advisor-config 的响应里读配置。 */
    function readAdvisor(state) {
      const raw = state && state.config && typeof state.config === 'object' ? state.config : null;
      return {
        found: raw !== null,
        error: state && state.error,
        loading: state && state.loading === true,
        enabled: raw !== null && raw.enabled !== false,
        provider: raw && typeof raw.provider === 'string' ? raw.provider : '',
        model: raw && typeof raw.model === 'string' ? raw.model : '',
        reasoningEffort: raw && typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : '',
        mode: raw && raw.mode === 'proactive' ? 'proactive' : 'tool',
        reviewEverySteps: raw && typeof raw.reviewEverySteps === 'number' ? raw.reviewEverySteps : 10,
      };
    }
    function hasRoute(directory, provider, model) {
      return (directory?.groups ?? []).some((g) => g.id === provider && (g.models ?? []).some((m) => m.id === model));
    }
    function modelLabel(directory, provider, model) {
      for (const g of directory?.groups ?? []) {
        if (g.id !== provider) continue;
        const hit = (g.models ?? []).find((m) => m.id === model);
        if (hit) return hit.name;
      }
      return undefined;
    }
    function effortsOf(directory, provider, model) {
      for (const g of directory?.groups ?? []) {
        if (g.id !== provider) continue;
        const hit = (g.models ?? []).find((m) => m.id === model);
        return hit?.reasoning?.efforts ?? [];
      }
      return [];
    }
    function supportsEffort(model, effort) {
      if (!effort) return true;
      const efforts = model?.reasoning?.efforts ?? [];
      return efforts.some((e) => e.id === effort);
    }

    /** 插件自建配置端点（绕开 settings：DSHM 延迟挂载时 settings 命名空间为空）。 */
    const CONFIG_URL = '/api/dsh-tool-advisor-config';
    /** 模块级缓存：浮层秒开（先渲染上次配置，后台刷新覆盖）。 */
    let cfgMemo = null;
    function useAdvisorConfig() {
      const [state, setState] = useState(() => cfgMemo
        ? { loading: false, config: { ok: true, config: cfgMemo }, error: null }
        : { loading: true, config: null, error: null });
      const reload = useCallback(async () => {
        try {
          const res = await fetch(CONFIG_URL, { credentials: 'include', cache: 'no-store' });
          const body = await res.json().catch(() => null);
          if (body && body.ok) {
            cfgMemo = body.config;
            setState({ loading: false, config: { ok: true, config: body.config }, error: null });
          } else {
            setState({ loading: false, config: null, error: (body && body.error) || ('HTTP ' + res.status) });
          }
        } catch (e) {
          setState({ loading: false, config: null, error: String((e && e.message) || e) });
        }
      }, []);
      useEffect(() => { void reload(); }, [reload]);
      return { loading: state.loading, config: state.config, error: state.error, reload };
    }
    function useDirectory(directory) {
      return useSyncExternalStore((fn) => directory.subscribe(fn), () => directory.getSnapshot());
    }

    /** 写回配置：成功则本地乐观生效，失败把原因直接显示在浮层里。 */
    function AdvisorEntry({ directory, load, locale }) {
      const t = translatorFor(locale);
      const cfg = useAdvisorConfig();
      const dir = useDirectory(directory);
      const advisor = readAdvisor(cfg);
      const [override, setOverride] = useState(null);
      const [open, setOpen] = useState(false);
      const [busy, setBusy] = useState(false);
      const [errorText, setErrorText] = useState('');
      const rootRef = React.useRef(null);
      useEffect(() => { load(); }, [load]);
      // 点击外部 / Escape 关闭。
      useEffect(() => {
        if (!open) return;
        const onDown = (e) => { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false); };
        const onKey = (e) => { if (e.key === 'Escape') setOpen(false); };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
      }, [open]);
      // 乐观值优先：写完立刻反映，不等 describe 刷新。
      const view = override === null ? advisor : { ...advisor, ...override };
      const configured = view.found && view.enabled && view.provider !== '' && view.model !== '';
      const label = !view.found
        ? t('unconfigured')
        : !configured ? t('off') : (modelLabel(dir, view.provider, view.model) ?? view.model);
      const detail = configured && !hasRoute(dir, view.provider, view.model) ? t('unavailable') : undefined;
      const groups = dir?.groups ?? [];
      const efforts = configured ? effortsOf(dir, view.provider, view.model) : [];
      const write = async (patch) => {
        if (busy) return;
        setBusy(true);
        setErrorText('');
        try {
          const res = await fetch(CONFIG_URL, {
            method: 'POST',
            credentials: 'include',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          });
          const body = await res.json().catch(() => null);
          if (!body || body.ok !== true) throw new Error((body && body.error) || ('HTTP ' + res.status));
          setOverride((prev) => ({ ...(prev ?? {}), ...patch }));
          void cfg.reload();
        } catch (e) {
          setErrorText(String((e && e.message) || e));
        } finally {
          setBusy(false);
        }
      };
      const option = (key, selected, text, onClick, title, disabled) => h('button', {
        key, type: 'button', role: 'menuitemradio', 'aria-checked': selected, disabled: busy || disabled === true,
        className: 'dsh-tool-advisor-option' + (selected ? ' is-selected' : ''),
        ...(title ? { title } : {}),
        onClick,
      },
        h('span', { className: 'dsh-tool-advisor-optionCopy' }, h('span', null, text)),
        h('span', { className: 'dsh-tool-advisor-check', 'aria-hidden': 'true' }, selected ? '✓' : null),
      );
      const statusLine = view.found
        ? null
        : t('noNs') + (view.loading ? '（加载中…）' : '（' + CONFIG_URL + '：' + String(view.error || '无响应') + '）');
      return h('div', { ref: rootRef, className: 'dsh-tool-advisor-root' },
        h('button', {
          type: 'button',
          className: 'dsh-tool-advisor-trigger' + (configured ? ' is-on' : ''),
          'aria-haspopup': 'menu', 'aria-expanded': open,
          'aria-label': t('title') + ': ' + label,
          title: detail ? label + ' · ' + detail : label,
          onClick: () => setOpen((v) => !v),
        },
          h('span', { className: 'dsh-tool-advisor-dot', 'aria-hidden': 'true' }),
          h('span', { className: 'dsh-tool-advisor-triggerLabel' }, t('title')),
          h('span', { className: 'dsh-tool-advisor-triggerValue' }, label, detail ? ' · ' + detail : null),
          h('span', { className: 'dsh-tool-advisor-chevron', 'aria-hidden': 'true' }, open ? '\u2303' : '\u2304'),
        ),
        open && h('div', { className: 'dsh-tool-advisor-popover', role: 'menu', 'aria-label': t('title') },
          statusLine ? h('div', { className: 'dsh-tool-advisor-note is-warn' }, statusLine) : null,
          errorText ? h('div', { className: 'dsh-tool-advisor-note is-error' }, errorText) : null,
          option('off', !view.enabled || !configured, t('off'), () => write({ enabled: false })),
          h('div', { className: 'dsh-tool-advisor-modes', role: 'group', 'aria-label': t('modeTitle') },
            option('mode:tool', view.mode !== 'proactive', t('modeTool'), () => write({ mode: 'tool' })),
            option('mode:proactive', view.mode === 'proactive', t('modeProactive'), () => write({ mode: 'proactive', reviewEverySteps: view.reviewEverySteps ?? 10 })),
          ),
          view.mode === 'proactive' ? h('div', { className: 'dsh-tool-advisor-steps', role: 'group', 'aria-label': t('stepsTitle') },
            h('div', { className: 'dsh-tool-advisor-groupLabel' }, t('stepsTitle')),
            h('div', { className: 'dsh-tool-advisor-stepper' },
              h('button', {
                type: 'button', className: 'dsh-tool-advisor-stepBtn',
                disabled: locked || ((view.reviewEverySteps ?? 10) <= 1),
                onClick: () => write({ reviewEverySteps: Math.max(1, (view.reviewEverySteps ?? 10) - 1) }),
              }, '−'),
              h('span', { className: 'dsh-tool-advisor-stepNum' }, String(view.reviewEverySteps ?? 10)),
              h('button', {
                type: 'button', className: 'dsh-tool-advisor-stepBtn',
                disabled: locked || ((view.reviewEverySteps ?? 10) >= 1000),
                onClick: () => write({ reviewEverySteps: Math.min(1000, (view.reviewEverySteps ?? 10) + 1) }),
              }, '+'),
            ),
          ) : null,
          groups.map((group) => h('div', { key: group.id, className: 'dsh-tool-advisor-group', role: 'group', 'aria-label': group.name },
            h('div', { className: 'dsh-tool-advisor-groupLabel' }, group.name),
            (group.models ?? []).map((model) => {
              const selected = configured && view.provider === group.id && view.model === model.id;
              return option(group.id + '/' + model.id, selected, model.name, () => write({
                enabled: true, provider: group.id, model: model.id,
                // 换模型时保留 effort 仅当该模型支持；否则清空用模型默认（MiniMax 的 DROPPABLE_PARAMETER 语义）。
                reasoningEffort: supportsEffort(model, view.reasoningEffort) ? view.reasoningEffort : '',
              }), model.name);
            }),
          )),
          groups.length === 0 ? h('div', { className: 'dsh-tool-advisor-empty', role: 'status' }, t('empty')) : null,
          efforts.length > 0 ? h('div', { className: 'dsh-tool-advisor-effort' },
            h('div', { className: 'dsh-tool-advisor-groupLabel' }, t('effort')),
            h('div', { className: 'dsh-tool-advisor-chips' },
              option('effort:default', view.reasoningEffort === '', t('defaultEffort'), () => write({ reasoningEffort: '' })),
              efforts.map((item) => option('effort:' + item.id, view.reasoningEffort === item.id, item.name, () => write({ reasoningEffort: item.id }))),
            ),
          ) : null,
        ),
      );
    }

    /** 错误边界：渲染异常直接显示成红字（DSH 吞进空元素，console 在浏览器里）。 */
    function AdvisorSlotEntry(props) {
      const [err, setErr] = useState(null);
      if (err) {
        return h('div', {
          className: 'dsh-tool-advisor-errorbox',
          title: '点击隐藏',
          onClick: () => setErr(null),
        }, 'advisor error: ' + String(err && err.message ? err.message : err).slice(0, 240));
      }
      return h(AdvisorEntry, props);
    }

    // ── 入口 ─────────────────────────────────────────────────────────────────────────

    /** 当前语言 id（如 zh-CN → zh）；locale 服务缺席时用英文。 */
    function currentLocale(ctx) {
      try { return ctx.locale.getLocale().id } catch { return undefined }
    }

    /** 一次性注入样式；类名带插件前缀，避免与宿主 CSS module 冲突。 */
    function ensureStyle() {
      if (typeof document === 'undefined' || document.getElementById('dsh-tool-advisor-style')) return;
      const style = document.createElement('style');
      style.id = 'dsh-tool-advisor-style';
      // 1:1 镜像原生模型菜单（ModelSelect.module.css + MenuSurface）的视觉：
      // 同一块表面材质、34px 行高、13px/18px 字号、--dsw-* 设计变量。
      style.textContent = [
        '.dsh-tool-advisor-root{position:relative;display:inline-flex;align-items:center}',
        // 触发按钮 = 原生 .cell（模型/推理等级那两行的样式）
        '.dsh-tool-advisor-trigger{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:auto;min-width:100%;height:34px;padding:0 8px;border:none;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary,inherit);font-size:13px;line-height:20px;cursor:pointer;text-align:left;outline:none;white-space:nowrap}',
        '.dsh-tool-advisor-trigger:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}',
        '@media (hover: hover){.dsh-tool-advisor-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
        '.dsh-tool-advisor-trigger:disabled{color:var(--dsw-alias-label-dimmed,inherit);cursor:default}',
        '.dsh-tool-advisor-dot{flex:0 0 6px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-quaternary,transparent)}',
        '.dsh-tool-advisor-trigger.is-on .dsh-tool-advisor-dot{background:#34c759}',
        '.dsh-tool-advisor-triggerLabel{flex:0 0 auto;white-space:nowrap}',
        '.dsh-tool-advisor-triggerValue{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right;color:var(--dsw-alias-label-tertiary)}',
        '.dsh-tool-advisor-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--dsw-alias-label-tertiary)}',
        // 浮层 = 原生 MenuSurface 卡片材质
        '.dsh-tool-advisor-popover{box-sizing:border-box;position:absolute;right:0;bottom:calc(100% + 8px);z-index:1100;display:flex;flex-direction:column;width:min(300px, calc(100vw - 24px));max-height:min(380px, calc(100dvh - 96px));overflow-y:auto;overflow-x:hidden;padding:4px;border:none;border-radius:var(--dsw-radius-lg, 12px);background:var(--dsw-alias-bg-elevated, #fff);box-shadow:var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,.18));color:var(--dsw-alias-label-primary,inherit)}',
        // 选项行 = 原生 .option（34px，选中态是尾部对勾而非填充）
        '.dsh-tool-advisor-option{box-sizing:border-box;display:flex;align-items:center;gap:6px;width:auto;min-width:100%;min-height:34px;padding:5px 7px;border:none;border-radius:var(--dsw-radius-md);outline:none;background:transparent;color:inherit;text-align:left;cursor:pointer}',
        '.dsh-tool-advisor-option:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}',
        '@media (hover: hover){.dsh-tool-advisor-option:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
        '.dsh-tool-advisor-option.is-selected{background:transparent}',
        '.dsh-tool-advisor-option:disabled{color:var(--dsw-alias-label-dimmed,inherit);cursor:default}',
        '.dsh-tool-advisor-optionCopy{display:flex;flex:1;flex-direction:column;min-width:0}',
        '.dsh-tool-advisor-optionCopy > span{overflow:hidden;color:inherit;font-size:13px;line-height:18px;font-weight:400;text-overflow:ellipsis;white-space:nowrap}',
        '.dsh-tool-advisor-check{display:grid;place-items:center;flex:0 0 14px;width:14px;height:14px;color:var(--dsw-alias-label-primary)}',
        // 分组标题：原生 MenuGroup 的紧凑节奏
        '.dsh-tool-advisor-group{display:flex;flex-direction:column}',
        '.dsh-tool-advisor-groupLabel{padding:5px 7px 3px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}',
        '.dsh-tool-advisor-empty{padding:12px 7px;color:var(--dsw-alias-label-tertiary,inherit);font-size:13px}',
        // 模式区（紧跟 Off 之后，与选项行同节奏）+ 思考强度胶囊
        '.dsh-tool-advisor-modes{display:flex;flex-direction:column;gap:2px;padding-bottom:4px;margin-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18))}',
        '.dsh-tool-advisor-effort{display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18));margin-top:4px;padding-top:4px}',
        '.dsh-tool-advisor-chips{display:flex;flex-wrap:wrap;gap:4px;padding:2px 7px 6px}',
        '.dsh-tool-advisor-chips .dsh-tool-advisor-option{width:auto;min-width:0;min-height:28px;padding:4px 10px}',
        '.dsh-tool-advisor-chips .dsh-tool-advisor-check{flex:0 0 12px;width:12px;height:12px}',
        // proactive 的审阅间隔步进器
        '.dsh-tool-advisor-steps{display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18));margin-top:4px;padding-top:4px}',
        '.dsh-tool-advisor-stepper{display:flex;align-items:center;gap:8px;padding:2px 7px 6px}',
        '.dsh-tool-advisor-stepBtn{width:26px;height:26px;border:none;border-radius:var(--dsw-radius-md);background:transparent;color:inherit;font-size:14px;cursor:pointer;outline:none}',
        '.dsh-tool-advisor-stepBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
        '.dsh-tool-advisor-stepBtn:disabled{opacity:.45;cursor:default}',
        '.dsh-tool-advisor-stepNum{min-width:3em;text-align:center;font-size:13px;line-height:18px;font-weight:600}',
        // 诊断（错误/提示红黄条）
        '.dsh-tool-advisor-note{padding:5px 7px;font-size:11px;line-height:16px;border-radius:var(--dsw-radius-md);margin-bottom:4px}',
        '.dsh-tool-advisor-note.is-warn{background:rgba(255,159,10,.12);color:#b26a00}',
        '.dsh-tool-advisor-note.is-error{background:rgba(255,59,48,.12);color:#c0392b}',
        '.dsh-tool-advisor-errorbox{max-width:260px;padding:5px 7px;font-size:11px;line-height:15px;color:#c0392b;background:rgba(255,59,48,.10);border-radius:var(--dsw-radius-md);cursor:pointer;white-space:pre-wrap}',
      ].join('');
      document.head.appendChild(style);
    }

    function apply(ctx) {
      ensureStyle();
      ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'tool-advisor',
        order: 20,
        inject: (sessionId) => {
          const md = ctx.modelDirectories;
          const safe = md && typeof md.directoryFor === 'function';
          return {
            locale: currentLocale(ctx),
            directory: safe ? md.directoryFor(sessionId).store : null,
            load: () => { if (safe) void md.directoryFor(sessionId).load().catch(() => {}); },
          };
        },
      }, AdvisorSlotEntry));
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = 'tool-advisor-client';
    return module.exports;
  },
});
