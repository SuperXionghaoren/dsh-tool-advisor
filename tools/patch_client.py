#!/usr/bin/env python3
"""给 lib/client.js 增加：模式切换（tool/proactive）+ 审阅间隔步进器 + 相关文案样式。"""
import sys

p = '/storage/Users/currentUser/Download/com.work.pc.doubao/dsh-tool-advisor/lib/client.js'
s = open(p, encoding='utf-8').read()

def rep(old, new, tag):
    global s
    assert old in s, 'anchor missing: ' + tag
    s = s.replace(old, new, 1)

# ── 1) 文案
rep("""      zh: { title: '顾问', off: '关闭', unavailable: '不可用', empty: '没有可选的顾问模型', unconfigured: '未配置', noNs: '读不到本插件的配置命名空间', effort: '思考强度', defaultEffort: '默认' },""",
"""      zh: { title: '顾问', off: '关闭', unavailable: '不可用', empty: '没有可选的顾问模型', unconfigured: '未配置', noNs: '读不到本插件的配置命名空间', effort: '思考强度', defaultEffort: '默认', modeTitle: '审阅模式', modeTool: '关键节点（主模型决定何时问）', modeProactive: '主动模式（每 N 步自动审阅）', stepsTitle: '审阅间隔（assistant 步）' },""", 'strings-zh')
rep("""      en: { title: 'Advisor', off: 'Off', unavailable: 'unavailable', empty: 'No advisor model available', unconfigured: 'Not configured', noNs: 'Cannot read this plugin config namespace', effort: 'Reasoning', defaultEffort: 'Default' },""",
"""      en: { title: 'Advisor', off: 'Off', unavailable: 'unavailable', empty: 'No advisor model available', modeTitle: 'Review mode', modeTool: 'Key moments (main model decides)', modeProactive: 'Proactive (review every N steps)', stepsTitle: 'Interval (assistant steps)' },""", 'strings-en')

# ── 2) readAdvisor：读 mode/reviewEverySteps
rep("""        reasoningEffort: raw && typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : '',
      };
    }""",
"""        reasoningEffort: raw && typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort : '',
        mode: raw && raw.mode === 'proactive' ? 'proactive' : 'tool',
        reviewEverySteps: raw && typeof raw.reviewEverySteps === 'number' ? raw.reviewEverySteps : 10,
      };
    }""", 'readAdvisor-fields')

# ── 3) 浮层：Off 之后插模式区 + 步进器（proactive 时显示）
rep("""          option('off', !view.enabled || !configured, t('off'), () => write({ enabled: false })),""",
"""          option('off', !view.enabled || !configured, t('off'), () => write({ enabled: false })),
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
          ) : null,""", 'popover-modes')

# ── 4) 样式：模式区 + 步进器（追加在 errorbox 样式之后）
rep("""        '.dsh-tool-advisor-errorbox{max-width:260px;padding:4px 8px;font-size:11px;line-height:15px;color:#c0392b;background:rgba(255,59,48,.10);border-radius:6px;cursor:pointer;white-space:pre-wrap}',""",
"""        '.dsh-tool-advisor-errorbox{max-width:260px;padding:4px 8px;font-size:11px;line-height:15px;color:#c0392b;background:rgba(255,59,48,.10);border-radius:6px;cursor:pointer;white-space:pre-wrap}',
        '.dsh-tool-advisor-modes{display:flex;flex-direction:column;gap:2px;padding-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18));margin-bottom:4px}',
        '.dsh-tool-advisor-steps{display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-subtle,rgba(127,127,127,.18));margin-top:4px}',
        '.dsh-tool-advisor-stepper{display:flex;align-items:center;gap:8px;padding:2px 8px 6px}',
        '.dsh-tool-advisor-stepBtn{width:26px;height:26px;border:none;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-subtle,rgba(127,127,127,.10));color:inherit;font-size:14px;cursor:pointer}',
        '.dsh-tool-advisor-stepBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}',
        '.dsh-tool-advisor-stepBtn:disabled{opacity:.45;cursor:default}',
        '.dsh-tool-advisor-stepNum{min-width:3em;text-align:center;font-size:13px;font-weight:600}',""", 'styles')

open(p, 'w', encoding='utf-8').write(s)
print('client patched: mode switch + interval stepper')
