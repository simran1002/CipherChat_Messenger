/**
 * Browser notification + sound service.
 *
 * `vibrate` is a Notification API option that newer lib.dom typings only allow
 * on service-worker notifications, so it is re-added here as an extension of
 * NotificationOptions (unsupported options are ignored by the browser).
 * `actions` is deliberately NOT accepted: Chromium throws a TypeError when it
 * is passed to `new Notification(...)` outside a service worker, which used to
 * make every message notification silently fail.
 *
 * Permission is never requested at import time — browsers ignore (or
 * penalise) prompts that don't follow a user gesture. Call
 * `requestPermission()` from a click handler instead.
 */
type RichNotificationOptions = Omit<NotificationOptions, "actions"> & {
  vibrate?: number[];
};

class NotificationService {
  permission: NotificationPermission;
  soundEnabled: boolean;
  private _audioCtx: AudioContext | null;

  constructor() {
    this.permission = 'Notification' in window ? Notification.permission : 'denied';
    this.soundEnabled = localStorage.getItem('cipherchat-sound') !== 'false';
    this._audioCtx = null;
  }

  private _getAudioCtx(): AudioContext {
    if (!this._audioCtx) {
      const AudioCtxCtor = (window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) as typeof AudioContext;
      this._audioCtx = new AudioCtxCtor();
    }
    return this._audioCtx;
  }

  playSound(type: string = 'message'): void {
    if (!this.soundEnabled) return;
    try {
      const ctx = this._getAudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      if (type === 'message') {
        // Two-tone "ding" at 880Hz then 1100Hz
        osc.frequency.setValueAtTime(880, ctx.currentTime);
        osc.frequency.setValueAtTime(1100, ctx.currentTime + 0.08);
        gain.gain.setValueAtTime(0.3, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.3);
        osc.start(ctx.currentTime);
        osc.stop(ctx.currentTime + 0.3);
      } else {
        // Soft blip for typing/join/leave
        osc.frequency.setValueAtTime(600, ctx.currentTime);
        gain.gain.setValueAtTime(0.15, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
        osc.start(ctx.currentTime);
        osc.stop(ctx.currentTime + 0.15);
      }
    } catch {
      // AudioContext blocked until first user gesture — silently skip
    }
  }

  setSoundEnabled(enabled: boolean): void {
    this.soundEnabled = enabled;
    localStorage.setItem('cipherchat-sound', enabled ? 'true' : 'false');
  }

  isSoundEnabled(): boolean {
    return this.soundEnabled;
  }

  /** Must run from a user gesture (button click) — see the header note. */
  async requestPermission(): Promise<NotificationPermission> {
    if ('Notification' in window) {
      this.permission = await Notification.requestPermission();
      return this.permission;
    }
    return 'denied';
  }

  /** Current permission, re-read from the browser (it can change in site settings without a prompt). */
  getPermissionStatus(): NotificationPermission {
    if ('Notification' in window) this.permission = Notification.permission;
    return this.permission;
  }

  async showNotification(title: string, options: RichNotificationOptions = {}): Promise<Notification | undefined> {
    if (this.permission !== 'granted') {
      return;
    }

    const defaultOptions: RichNotificationOptions = {
      icon: '/logo192.png',
      badge: '/logo192.png',
      vibrate: [200, 100, 200],
      requireInteraction: false,
      ...options
    };

    try {
      const notification = new Notification(title, defaultOptions);

      // Auto close after 5 seconds
      setTimeout(() => {
        notification.close();
      }, 5000);

      return notification;
    } catch (error) {
      console.error('Error showing notification:', error);
    }
  }

  async showMessageNotification(senderName: string, message: string, chatroomName: string): Promise<Notification | undefined> {
    this.playSound('message');
    return this.showNotification(
      `New message from ${senderName}`,
      {
        body: message.length > 50 ? `${message.substring(0, 50)}...` : message,
        tag: `message-${Date.now()}`, // Prevent duplicate notifications
        data: {
          type: 'message',
          sender: senderName,
          chatroom: chatroomName
        }
      }
    );
  }

  isSupported(): boolean {
    return 'Notification' in window;
  }
}

// Create singleton instance
const notificationService = new NotificationService();

export default notificationService;
