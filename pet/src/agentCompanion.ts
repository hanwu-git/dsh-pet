import { invoke } from '@tauri-apps/api/core';
import { catAudio } from './audio';

export type AgentStatusKind = 'working' | 'thinking' | 'waiting' | 'done' | 'error' | 'idle';
export type AgentActionKind =
  | 'happy'
  | 'pet'
  | 'angry'
  | 'curious'
  | 'sleep'
  | 'wake'
  | 'tail_pat';

export interface AgentCompanionEvent {
  kind: 'status' | 'action' | 'bubble';
  status?: AgentStatusKind | string;
  action?: AgentActionKind | string;
  source?: string;
  text?: string;
  tool?: string;
  autoType?: boolean;
  sound?: boolean;
  ttlMs?: number;
  /** DSH session this notice is about; enables click-to-jump. */
  sessionId?: string;
  ts?: number;
}

export interface AgentCompanionTarget {
  onKeyDown(vk: number, repeat?: boolean): void;
  onKeyUp(vk: number): void;
  triggerCuriousDemo(duration?: number): void;
  triggerCrossDemo(): void;
  triggerSleepDemo(): void;
  triggerHappyDemo?(duration?: number): void;
  triggerWakeDemo?(): void;
  triggerTailPatDemo?(): void;
}

// Natural coding keystroke VKs (home-row letters, symbols, space, enter, backspace)
const CODING_VKS: readonly number[] = [
  0x41, 0x43, 0x44, 0x45, 0x46, 0x47, 0x49, 0x4c, 0x4d, 0x4e,
  0x4f, 0x50, 0x52, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x20,
  0x20, 0x0d, 0x08, 0xbc, 0xbe,
];

export interface AgentCompanionOptions {
  bubbleEl: HTMLDivElement | null;
  getTarget: () => AgentCompanionTarget | null;
  is3DTarget: () => boolean;
  allowSound: () => boolean;
  /** Called when the user clicks a bubble that carries a session id. */
  onClickNavigate?: (sessionId: string) => void;
}

export class AgentCompanionController {
  private readonly bubbleEl: HTMLDivElement | null;
  private readonly getTarget: () => AgentCompanionTarget | null;
  private readonly is3DTarget: () => boolean;
  private readonly allowSound: () => boolean;

  private activeStatus: AgentStatusKind = 'idle';
  private privacyPaused = false;
  private autoTyping = false;
  private realUserInputUntil = 0;
  private typeTimer: number | null = null;
  private releaseTimers = new Set<number>();
  private heldVirtualVks = new Set<number>();
  private ttlTimer: number | null = null;
  private burstRemaining = 0;
  private lastSoundAt = 0;
  /** True while the DSH host reports a running task (drives the persistent working bubble). */
  private taskRunning = false;
  /** Text/source currently shown, kept so a re-assert can restore it without flicker. */
  private workingText = '任务执行中…';
  /** Close button appended to the bubble (pointer-events:auto, the pill itself is none). */
  private closeBtnEl: HTMLButtonElement | null = null;

  /** The session id carried by the notice currently on screen, if the host supplied one.
   *  A bubble click uses it to ask DSH to re-open that conversation. */
  private lastSessionId: string | null = null;
  /** Called with a session id when the user clicks a bubble that is about one. */
  public onClickNavigate: ((sessionId: string) => void) | null = null;

  constructor(opts: AgentCompanionOptions) {
    this.bubbleEl = opts.bubbleEl;
    this.getTarget = opts.getTarget;
    this.is3DTarget = opts.is3DTarget;
    this.allowSound = opts.allowSound;
    this.onClickNavigate = opts.onClickNavigate ?? null;
    this.attachCloseButton();
    this.attachBubbleClick();
  }

  /** Clicking the pill (not the ✕) asks DSH to jump back to the session the notice is about,
   *  then dismisses the notice — the jump itself is the acknowledgement, so leaving the pill
   *  on screen afterwards would just be stale. When the notice carries no session id (or the
   *  shell has no navigation hook), fall back to a plain dismissal. */
  private attachBubbleClick(): void {
    const el = this.bubbleEl;
    if (!el) return;
    el.style.pointerEvents = 'auto';
    el.style.cursor = 'pointer';
    el.addEventListener('click', (e) => {
      // Ignore clicks on the close button (it stops propagation, but be defensive).
      if ((e.target as HTMLElement)?.dataset?.bubbleAction === 'close') return;
      if (this.lastSessionId && this.onClickNavigate) {
        this.onClickNavigate(this.lastSessionId);
      }
      this.onBubbleDismissed();
    });
  }

  /** Tell the native shell whether the pill is on screen. The window is click-through by
   *  default; the Rust hit-test only stops ignoring cursor events over the pill when this
   *  flag is set — without it the bubble renders but every click falls through to the
   *  desktop, so click-to-jump can never fire. */
  private notifyBubbleOpen(open: boolean): void {
    if (open === this.bubbleOpenNotified) return;
    this.bubbleOpenNotified = open;
    try {
      void invoke('set_agent_bubble_open', { open }).catch(() => {});
    } catch {
      /* command unavailable (OBS/browser page) — cosmetic only */
    }
  }
  private bubbleOpenNotified = false;

  /** Append a ✕ button inside the pill. The pill is pointer-events:none, so the button
   *  re-enables its own pointer events — click-through behaviour is unaffected elsewhere. */
  private attachCloseButton(): void {
    const el = this.bubbleEl;
    if (!el) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.setAttribute('aria-label', '关闭提示');
    btn.dataset.bubbleAction = 'close';
    btn.className = 'agent-bubble-close';
    btn.style.cssText = [
      'pointer-events:auto',
      'margin-left:6px',
      'padding:0 2px',
      'border:0',
      'background:transparent',
      'color:inherit',
      'font-size:13px',
      'line-height:1',
      'cursor:pointer',
      'opacity:0.75',
      'transition:font-size 0.14s ease-out',
    ].join(';');
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      this.onBubbleDismissed();
    });
    el.appendChild(btn);
    this.closeBtnEl = btn;
  }

  /** User clicked the bubble's ✕. Hide it, then restore the persistent "working" bubble if
   *  a DSH task is still running — that is the whole point: the running notice comes BACK
   *  once a newer (done/error/waiting) notice has been dismissed. */
  private onBubbleDismissed(): void {
    this.clearTtlTimer();
    this.hideBubble();
    if (this.taskRunning && !this.privacyPaused) {
      // Re-assert immediately; no TTL — it stays until the task ends or another notice lands.
      this.showBubble('DSH', this.workingText, 'working');
      this.activeStatus = 'working';
    } else {
      this.activeStatus = 'idle';
    }
  }

  /** External hook for the settings/cat-switch path: re-assert the running bubble if a task
   *  is running and the bubble is currently hidden (e.g. after a skin change re-rendered). */
  public reassertWorkingBubble(): void {
    if (!this.taskRunning || this.privacyPaused) return;
    if (!this.bubbleEl || !this.bubbleEl.classList.contains('hidden')) return;
    this.showBubble('DSH', this.workingText, 'working');
    this.activeStatus = 'working';
  }

  public setPrivacyMode(active: boolean): void {
    this.privacyPaused = Boolean(active);
    if (this.privacyPaused) {
      this.releaseAllVirtualKeys();
      this.hideBubble();
    } else {
      this.reassertWorkingBubble();
    }
  }

  /** Pause synthetic coding keystrokes briefly so the user's real keyboard/mouse always wins. */
  public notifyRealUserInput(): void {
    if (!this.autoTyping) return;
    this.realUserInputUntil = performance.now() + 1800;
    this.releaseAllVirtualKeys();
  }

  public handleEvent(ev: AgentCompanionEvent): void {
    if (!ev || typeof ev !== 'object') return;
    if (this.privacyPaused) return;

    this.clearTtlTimer();
    const target = this.getTarget();
    const is3d = this.is3DTarget();
    const ttl = Math.max(1200, Math.min(300_000, ev.ttlMs ?? 6500));

    if (ev.kind === 'action' && ev.action) {
      this.stopAutoTyping();
      this.activeStatus = 'idle';
      this.dispatchAction(ev.action, target, is3d);
      if (ev.text) {
        this.showBubble(ev.source, ev.text, 'info');
        this.scheduleTtlClear(ttl);
      }
      if (ev.sound && this.allowSound()) {
        this.playNoticeThrottled(ev.action === 'angry' ? 'error' : 'done');
      }
      return;
    }

    if (ev.kind === 'bubble') {
      if (ev.text) {
        this.showBubble(ev.source, ev.text, 'info');
        this.scheduleTtlClear(ttl);
      } else {
        this.hideBubble();
      }
      return;
    }

    const status = (ev.status || 'idle').toLowerCase() as AgentStatusKind;
    this.activeStatus = status;
    // Remember which session this notice is about so a bubble click can jump to it.
    // IMPORTANT: keep the PREVIOUS id when the new event carries none. agent/status events
    // arrive with an agent id (not the session id the user cares about), and the 3s working
    // heartbeat would otherwise wipe the session id that a done/error/waiting notice just
    // set — making click-to-jump dead for every completion notice.
    if (ev.sessionId) this.lastSessionId = ev.sessionId;

    // Track the running flag that drives the persistent bubble. `working` sets it;
    // `done`/`error`/`idle` clear it; `waiting`/`thinking` leave it untouched (the task is
    // still alive, it just wants your attention).
    if (status === 'working') {
      this.taskRunning = true;
      if (ev.text) this.workingText = ev.text;
    } else if (status === 'done' || status === 'error' || status === 'idle') {
      this.taskRunning = false;
    }

    switch (status) {
      case 'working': {
        // Heartbeat-aware: the DSH host re-sends `working` every few seconds while a task
        // runs. If a NEWER notice (done/error/waiting/info) is currently on screen, this
        // heartbeat must NOT stomp on it — it only refreshes our taskRunning flag. The
        // working bubble is (re)shown when the pill is hidden, which is exactly the
        // "dismiss a notice, running notice comes back" behaviour.
        const el = this.bubbleEl;
        const bubbleHidden = !el || el.classList.contains('hidden');
        const tone = el?.dataset.tone;
        const newerNoticeVisible = !bubbleHidden && tone !== undefined && tone !== 'working';
        if (newerNoticeVisible) {
          // Keep the newer notice; just remember we are still running.
          this.startAutoTypingIfNeeded(ev);
          return;
        }
        if (ev.autoType !== false) {
          this.startAutoTyping();
        } else {
          this.stopAutoTyping();
        }
        this.showBubble(ev.source, ev.text || '写代码中…', 'working');
        // The running bubble is PERSISTENT while a task runs: no auto-hide TTL. It only
        // leaves when the task ends or a newer notice replaces it (then dismiss restores it).
        this.clearTtlTimer();
        break;
      }
      case 'thinking': {
        if (ev.autoType) {
          this.startAutoTyping();
        } else {
          this.stopAutoTyping();
        }
        target?.triggerCuriousDemo(is3d ? 2.6 : 2600);
        this.showBubble(ev.source, ev.text || '思考中…', 'thinking');
        this.scheduleTtlClear(ev.ttlMs ?? 35_000);
        break;
      }
      case 'waiting': {
        this.stopAutoTyping();
        target?.triggerCuriousDemo(is3d ? 4.2 : 4200);
        this.showBubble(ev.source, ev.text || '等你确认操作', 'waiting');
        this.scheduleTtlClear(ev.ttlMs ?? 90_000);
        if (ev.sound !== false && this.allowSound()) {
          this.playNoticeThrottled('waiting');
        }
        break;
      }
      case 'done': {
        this.stopAutoTyping();
        if (target?.triggerHappyDemo) {
          target.triggerHappyDemo(is3d ? 2.8 : 2800);
        } else {
          target?.triggerCuriousDemo(is3d ? 2.2 : 2200);
        }
        this.showBubble(ev.source, ev.text || '任务完成！', 'done');
        this.scheduleTtlClear(ev.ttlMs ?? 6_500);
        if (ev.sound !== false && this.allowSound()) {
          this.playNoticeThrottled('done');
        }
        break;
      }
      case 'error': {
        this.stopAutoTyping();
        target?.triggerCrossDemo();
        this.showBubble(ev.source, ev.text || '任务出错了', 'error');
        this.scheduleTtlClear(ev.ttlMs ?? 8_500);
        if (ev.sound !== false && this.allowSound()) {
          this.playNoticeThrottled('error');
        }
        break;
      }
      default: {
        this.stopAutoTyping();
        if (ev.text) {
          this.showBubble(ev.source, ev.text, 'info');
          this.scheduleTtlClear(ev.ttlMs ?? 3_200);
        } else {
          this.hideBubble();
        }
        break;
      }
    }
  }

  private dispatchAction(
    action: string,
    target: AgentCompanionTarget | null,
    is3d: boolean,
  ): void {
    if (!target) return;
    switch (action.toLowerCase()) {
      case 'happy':
      case 'pet':
        if (target.triggerHappyDemo) {
          target.triggerHappyDemo(is3d ? 2.8 : 2800);
        } else {
          target.triggerCuriousDemo(is3d ? 2.4 : 2400);
        }
        break;
      case 'angry':
        target.triggerCrossDemo();
        break;
      case 'curious':
        target.triggerCuriousDemo(is3d ? 3.5 : 3500);
        break;
      case 'sleep':
        target.triggerSleepDemo();
        break;
      case 'wake':
        if (target.triggerWakeDemo) {
          target.triggerWakeDemo();
        } else {
          target.triggerCuriousDemo(is3d ? 1.5 : 1500);
        }
        break;
      case 'tail_pat':
        if (target.triggerTailPatDemo) {
          target.triggerTailPatDemo();
        } else {
          target.onKeyDown(0x0d, false);
          window.setTimeout(() => target.onKeyUp(0x0d), 140);
        }
        break;
    }
  }

  private playNoticeThrottled(kind: 'done' | 'waiting' | 'error'): void {
    const now = performance.now();
    if (now - this.lastSoundAt < 1200) return;
    this.lastSoundAt = now;
    catAudio.playAgentNotice(kind);
  }

  private startAutoTyping(): void {
    if (this.autoTyping) return;
    this.autoTyping = true;
    this.burstRemaining = 5 + Math.floor(Math.random() * 7);
    this.scheduleNextVirtualKey(40);
  }

  /** Start typing without disturbing a notice that is currently on screen. */
  private startAutoTypingIfNeeded(ev: AgentCompanionEvent): void {
    if (ev.autoType === false) {
      this.stopAutoTyping();
      return;
    }
    this.startAutoTyping();
  }

  private stopAutoTyping(): void {
    this.autoTyping = false;
    if (this.typeTimer !== null) {
      window.clearTimeout(this.typeTimer);
      this.typeTimer = null;
    }
    this.releaseAllVirtualKeys();
  }

  private releaseAllVirtualKeys(): void {
    for (const id of this.releaseTimers) {
      window.clearTimeout(id);
    }
    this.releaseTimers.clear();
    const target = this.getTarget();
    for (const vk of this.heldVirtualVks) {
      target?.onKeyUp(vk);
    }
    this.heldVirtualVks.clear();
  }

  private scheduleNextVirtualKey(delayMs: number): void {
    if (!this.autoTyping) return;
    if (this.typeTimer !== null) {
      window.clearTimeout(this.typeTimer);
    }
    this.typeTimer = window.setTimeout(() => {
      this.typeTimer = null;
      if (!this.autoTyping) return;

      const now = performance.now();
      if (this.privacyPaused || now < this.realUserInputUntil) {
        this.scheduleNextVirtualKey(260);
        return;
      }

      const target = this.getTarget();
      if (target) {
        const vk = CODING_VKS[Math.floor(Math.random() * CODING_VKS.length)];
        target.onKeyDown(vk, false);
        this.heldVirtualVks.add(vk);
        const holdMs = 55 + Math.floor(Math.random() * 55);
        const rid = window.setTimeout(() => {
          this.releaseTimers.delete(rid);
          if (this.heldVirtualVks.delete(vk)) {
            this.getTarget()?.onKeyUp(vk);
          }
        }, holdMs);
        this.releaseTimers.add(rid);
      }

      this.burstRemaining -= 1;
      if (this.burstRemaining <= 0) {
        this.burstRemaining = 5 + Math.floor(Math.random() * 8);
        this.scheduleNextVirtualKey(260 + Math.floor(Math.random() * 340));
      } else {
        this.scheduleNextVirtualKey(75 + Math.floor(Math.random() * 105));
      }
    }, delayMs);
  }

  private showBubble(
    source: string | undefined,
    text: string,
    tone: 'working' | 'thinking' | 'waiting' | 'done' | 'error' | 'info',
  ): void {
    const el = this.bubbleEl;
    if (!el) return;
    const prefix = source && source !== 'AI' && source !== 'MCP' ? `${source} · ` : '';
    const icon =
      tone === 'working'
        ? '💻'
        : tone === 'thinking'
          ? '🧠'
          : tone === 'waiting'
            ? '⏳'
            : tone === 'done'
              ? '✅'
              : tone === 'error'
                ? '❌'
                : '🐾';
    el.dataset.tone = tone;
    // IMPORTANT: write the text into a dedicated span, never el.textContent — the ✕ close
    // button is a child of the pill and would be destroyed by a textContent assignment.
    let textEl = el.querySelector<HTMLSpanElement>('.agent-bubble-text');
    if (!textEl) {
      // First call: build the structure. Clear any static placeholder text from index.html.
      el.textContent = '';
      textEl = document.createElement('span');
      textEl.className = 'agent-bubble-text';
      el.appendChild(textEl);
      if (this.closeBtnEl) el.appendChild(this.closeBtnEl);
      el.classList.add('agent-bubble--has-close');
    }
    textEl.textContent = `${icon} ${prefix}${text}`;
    el.classList.remove('hidden');
    this.notifyBubbleOpen(true);
  }

  private hideBubble(): void {
    if (!this.bubbleEl) return;
    this.bubbleEl.classList.add('hidden');
    this.notifyBubbleOpen(false);
  }

  private clearTtlTimer(): void {
    if (this.ttlTimer !== null) {
      window.clearTimeout(this.ttlTimer);
      this.ttlTimer = null;
    }
  }

  private scheduleTtlClear(ms: number): void {
    // dsh-pet: ttlMs 0 = stay until dismissed by click (configured via the settings page).
    if (ms <= 0) return;
    this.clearTtlTimer();
    this.ttlTimer = window.setTimeout(() => {
      this.ttlTimer = null;
      // A transient notice expired. If a DSH task is STILL running, fall back to the
      // persistent working bubble instead of going blank.
      if (this.taskRunning && !this.privacyPaused) {
        this.showBubble('DSH', this.workingText, 'working');
        this.activeStatus = 'working';
        return;
      }
      this.activeStatus = 'idle';
      this.stopAutoTyping();
      this.hideBubble();
    }, ms);
  }

  public getStatus(): AgentStatusKind {
    return this.activeStatus;
  }

  public dispose(): void {
    this.clearTtlTimer();
    this.stopAutoTyping();
    this.hideBubble();
  }
}
