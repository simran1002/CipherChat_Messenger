import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * Root render-error catcher. A throw anywhere in the routed tree used to blank
 * the whole page (React unmounts the root); this swaps in a reload panel
 * instead. Logging is console-only on purpose: the message may contain
 * decrypted DM text, so it never leaves the device.
 */
class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Unhandled render error:", error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        role="alert"
        className="min-h-screen bg-gray-900 flex items-center justify-center p-6 text-center"
      >
        <div className="max-w-md">
          <p className="text-2xl font-semibold text-white mb-2">Something went wrong</p>
          <p className="text-sm text-gray-400 mb-6">
            The page hit an unexpected error. Reloading usually fixes it; nothing you sent has been lost.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-primary-500 to-primary-600 hover:from-primary-600 hover:to-primary-700 text-white text-sm font-medium transition-all"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
