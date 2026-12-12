import { useRef, useEffect, useState } from "react";
import { BellIcon, CheckIcon } from "@heroicons/react/24/outline";
import { formatTime } from "../utils/helpers";
import notificationService from "../services/NotificationService";

/** In-memory notification row built by Header from `dmNotification` / `mentionNotification` socket events. */
export interface NotificationItem {
  id: number;
  from: string;
  message: string;
  room: string;
  conversationId?: string;
  /** Present on @mention notifications — makes the row navigate to the room. */
  chatroomId?: string;
  createdAt: string;
  read: boolean;
}

interface NotificationsPanelProps {
  notifications: NotificationItem[];
  onMarkAllRead: () => void;
  onClose: () => void;
  /** Optional row click handler (used for mention rows that navigate). */
  onItemClick?: (n: NotificationItem) => void;
}

const NotificationsPanel = ({ notifications, onMarkAllRead, onClose, onItemClick }: NotificationsPanelProps) => {
  const ref = useRef<HTMLDivElement>(null);
  // Desktop-notification permission is only requestable from a user gesture,
  // so the prompt lives behind this button rather than firing on page load.
  const [desktopPermission, setDesktopPermission] = useState<NotificationPermission>(() =>
    notificationService.getPermissionStatus()
  );

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [onClose]);

  const enableDesktop = async () => {
    setDesktopPermission(await notificationService.requestPermission());
  };

  const unread = notifications.filter((n) => !n.read).length;

  return (
    <div ref={ref} className="absolute right-0 top-10 w-80 bg-gray-800 border border-gray-700 rounded-2xl shadow-2xl z-50 overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-700">
        <div className="flex items-center gap-2">
          <BellIcon className="w-4 h-4 text-violet-400" />
          <span className="text-sm font-semibold text-white">Notifications</span>
          {unread > 0 && (
            <span className="text-xs bg-violet-600 text-white rounded-full px-1.5 py-0.5">{unread}</span>
          )}
        </div>
        {unread > 0 && (
          <button onClick={onMarkAllRead} className="text-xs text-violet-400 hover:text-violet-300 flex items-center gap-1">
            <CheckIcon className="w-3.5 h-3.5" /> Mark all read
          </button>
        )}
      </div>
      {notificationService.isSupported() && desktopPermission !== "granted" && (
        <div className="px-4 py-2.5 border-b border-gray-700/50 bg-gray-800/60">
          {desktopPermission === "denied" ? (
            <p className="text-[11px] text-gray-500">
              Desktop notifications are blocked for this site in your browser settings.
            </p>
          ) : (
            <button
              onClick={() => void enableDesktop()}
              className="w-full text-xs font-medium text-violet-300 border border-violet-500/30 hover:bg-violet-500/10 rounded-lg px-3 py-1.5 transition-colors"
            >
              Enable desktop notifications
            </button>
          )}
        </div>
      )}
      <div className="max-h-80 overflow-y-auto">
        {notifications.length === 0 ? (
          <div className="py-8 text-center text-gray-500 text-sm">No notifications</div>
        ) : (
          notifications.map((n) => {
            // Mentions open the room; DM notifications open the conversation.
            const clickable = !!onItemClick && !!(n.chatroomId || n.conversationId);
            return (
              <div
                key={n.id}
                role={clickable ? "button" : undefined}
                tabIndex={clickable ? 0 : undefined}
                onClick={clickable ? () => onItemClick!(n) : undefined}
                onKeyDown={
                  clickable
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onItemClick!(n);
                        }
                      }
                    : undefined
                }
                className={`px-4 py-3 border-b border-gray-700/50 ${!n.read ? "bg-violet-900/20" : ""} ${
                  clickable ? "cursor-pointer hover:bg-gray-700/50 focus:bg-gray-700/50 focus:outline-none transition-colors" : ""
                }`}
              >
                <div className="flex items-start gap-2">
                  {!n.read && <span className="w-2 h-2 bg-violet-400 rounded-full mt-1.5 shrink-0" />}
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-gray-200 font-medium truncate">{n.from}</p>
                    <p className="text-xs text-gray-400 truncate">{n.message}</p>
                    <p className="text-xs text-gray-600 mt-0.5">{n.room} · {formatTime(n.createdAt)}</p>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export default NotificationsPanel;
