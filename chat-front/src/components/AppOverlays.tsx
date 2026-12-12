/**
 * Global surfaces for a signed-in user that are not tied to one page: the command palette
 * (Ctrl/Cmd+K from anywhere) and the assistant. Mounted once inside the router; each
 * surface is loaded on first use. The assistant then stays mounted, so closing and
 * reopening it keeps the conversation until the user signs out or reloads.
 */
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { onAssistantRequest, onCommandPaletteRequest, openAssistant, type PaletteScope } from "../utils/appBus";

const CommandPalette = lazy(() => import("./CommandPalette"));
const AssistantPanel = lazy(() => import("./ai/AssistantPanel"));

interface AppOverlaysProps {
  onLogout: () => void;
}

const AppOverlays = ({ onLogout }: AppOverlaysProps) => {
  const navigate = useNavigate();
  const location = useLocation();
  const [palette, setPalette] = useState<{ scope?: PaletteScope } | null>(null);
  const [assistant, setAssistant] = useState<{ open: boolean } | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((current) => (current ? null : {}));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    const offPalette = onCommandPaletteRequest((scope) => setPalette({ scope }));
    const offAssistant = onAssistantRequest(() => setAssistant({ open: true }));
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      offPalette();
      offAssistant();
    };
  }, []);

  const closePalette = useCallback(() => setPalette(null), []);
  const closeAssistant = useCallback(() => setAssistant({ open: false }), []);

  const signOut = useCallback(() => {
    localStorage.removeItem("CC_Token");
    localStorage.removeItem("CC_User");
    onLogout();
    navigate("/");
  }, [onLogout, navigate]);

  return (
    <Suspense fallback={null}>
      {palette && (
        <CommandPalette
          initialScope={palette.scope}
          onDirectMessages={location.pathname.startsWith("/messages")}
          onClose={closePalette}
          onLogout={signOut}
          onOpenAssistant={openAssistant}
        />
      )}
      {assistant && <AssistantPanel open={assistant.open} onClose={closeAssistant} />}
    </Suspense>
  );
};

export default AppOverlays;
