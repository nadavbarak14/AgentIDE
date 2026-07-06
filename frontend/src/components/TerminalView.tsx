import { useState, useEffect, useRef, useCallback, useImperativeHandle, forwardRef } from 'react';
import { useTerminal } from '../hooks/useTerminal';
import { useWebSocket } from '../hooks/useWebSocket';
import { copyToClipboard } from '../utils/clipboard';

export interface TerminalViewHandle {
  sendInput: (data: string) => void;
  isScrolledUp: boolean;
  scrollToBottom: () => void;
}

interface TerminalViewProps {
  sessionId: string;
  active: boolean;
  fontSize?: number;
  onWsMessage?: (msg: import('../services/ws').WsServerMessage) => void;
  onBinaryData?: (data: ArrayBuffer) => void;
}

export const TerminalView = forwardRef<TerminalViewHandle, TerminalViewProps>(function TerminalView({ sessionId, active, fontSize = 14, onWsMessage, onBinaryData }, ref) {
  const containerRef = useRef<HTMLDivElement>(null);

  // Use refs so the terminal onData callback always calls the latest functions
  const sendInputRef = useRef<(data: string) => void>(() => {});
  const sendResizeRef = useRef<(cols: number, rows: number) => void>(() => {});
  const inputDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { initTerminal, write, fit, nudge, setFontSize, scrollToBottom, isScrolledUp, terminal: terminalRef2 } = useTerminal({
    onData: (data) => {
      sendInputRef.current(data);
      // Detect Enter key — triggers auto-switch in Dashboard
      if (data.includes('\r') || data.includes('\n')) {
        if (!inputDebounceRef.current) {
          window.dispatchEvent(new CustomEvent('c3:input-sent', { detail: { sessionId } }));
          inputDebounceRef.current = setTimeout(() => {
            inputDebounceRef.current = null;
          }, 500);
        }
      }
    },
    onResize: (cols, rows) => sendResizeRef.current(cols, rows),
  });

  const onWsMessageRef = useRef(onWsMessage);
  onWsMessageRef.current = onWsMessage;

  const onBinaryDataRef = useRef(onBinaryData);
  onBinaryDataRef.current = onBinaryData;

  const { connected, sendInput, sendResize } = useWebSocket({
    sessionId,
    enabled: active,
    onBinaryData: useCallback((data: ArrayBuffer) => {
      write(data);
      onBinaryDataRef.current?.(data);
    }, [write]),
    onMessage: useCallback((msg: import('../services/ws').WsServerMessage) => {
      onWsMessageRef.current?.(msg);
    }, []),
  });

  // Keep refs pointing to latest functions
  sendInputRef.current = sendInput;
  sendResizeRef.current = sendResize;

  // Expose handle for parent components (ClaudeActionBar, ScrollToBottomButton)
  useImperativeHandle(ref, () => ({
    sendInput,
    isScrolledUp,
    scrollToBottom,
  }), [sendInput, isScrolledUp, scrollToBottom]);

  useEffect(() => {
    if (containerRef.current) {
      const cleanup = initTerminal(containerRef.current);
      return cleanup;
    }
  }, [initTerminal]);

  // Multi-pass settle: after mount, run fit + scroll several times to handle
  // layout settling, scrollback arrival, and container dimension changes.
  // This is more reliable than trying to guess the exact right moment.
  useEffect(() => {
    const settle = () => {
      fit();
      terminalRef2.current?.scrollToBottom();
    };
    const timers = [50, 200, 500].map((ms) => setTimeout(settle, ms));
    return () => timers.forEach(clearTimeout);
  }, [fit]); // runs once on mount since fit is stable

  // When WebSocket connects, sync PTY dimensions and do a final settle pass
  // after scrollback has arrived.
  useEffect(() => {
    if (!connected || !terminalRef2.current) return;

    // Send current dimensions so PTY matches
    fit();
    sendResize(terminalRef2.current.cols, terminalRef2.current.rows);

    // After scrollback settles, final fit + nudge + scroll
    const timer = setTimeout(() => {
      if (!terminalRef2.current) return;
      nudge();
      terminalRef2.current.scrollToBottom();
    }, 300);
    return () => clearTimeout(timer);
  }, [connected, fit, sendResize, nudge]);

  useEffect(() => {
    return () => {
      if (inputDebounceRef.current) clearTimeout(inputDebounceRef.current);
    };
  }, []);

  // Nudge on grid/layout changes (panel resize, session switch, etc.)
  useEffect(() => {
    const handler = () => setTimeout(() => nudge(), 200);
    window.addEventListener('c3:grid-changed', handler);
    window.addEventListener('c3:panel-resized', handler);
    return () => {
      window.removeEventListener('c3:grid-changed', handler);
      window.removeEventListener('c3:panel-resized', handler);
    };
  }, [nudge]);

  // (Removed speculative focus/visibility refit — was causing terminal.resize()
  // to fire on every refocus, which could reflow the visible buffer narrow if
  // fit() computed wrong cols. Keep this comment as a tombstone so we don't
  // re-add it without evidence.)

  // Update terminal font size when prop changes
  useEffect(() => {
    setFontSize(fontSize);
  }, [fontSize, setFontSize]);


  // Scroll: send PageUp/PageDown directly to the running program. tmux passes
  // them through to Claude Code (or whatever TUI is running), which handles
  // its own scroll — no tmux copy-mode dance, and Enter/typing still works.
  const scrollUp = useCallback(() => {
    sendInput('\x1b[5~'); // PageUp
  }, [sendInput]);

  const scrollDown = useCallback(() => {
    sendInput('\x1b[6~'); // PageDown
  }, [sendInput]);

  // Copy the current xterm selection to the LOCAL clipboard. The selection is
  // made by holding Shift (Win/Linux) or Option (Mac) and dragging, which
  // bypasses Claude Code's mouse capture. Uses the shared helper so it works
  // over plain HTTP (where navigator.clipboard is undefined).
  const [justCopied, setJustCopied] = useState(false);
  const copySelection = useCallback(async () => {
    const sel = terminalRef2.current?.getSelection() ?? '';
    if (!sel) return false;
    const ok = await copyToClipboard(sel);
    if (ok) {
      setJustCopied(true);
      setTimeout(() => setJustCopied(false), 1000);
    }
    return ok;
  }, [terminalRef2]);

  // Copy-on-release: grab the selection the instant the drag ends, before
  // Claude Code's next repaint clears it. This is what makes selecting-then-
  // copying reliable with a mouse-capturing TUI — no trip to a button needed.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onMouseUp = () => {
      // Defer a tick so xterm finalizes the selection first.
      setTimeout(() => { void copySelection(); }, 0);
    };
    el.addEventListener('mouseup', onMouseUp);
    return () => el.removeEventListener('mouseup', onMouseUp);
  }, [copySelection]);

  return (
    <div className="relative w-full h-full">
      <div
        ref={containerRef}
        className="w-full h-full overscroll-contain"
        style={{ backgroundColor: '#1a1b26' }}
      />
      {/* Controls: scroll (PageUp/PageDown → Claude Code), copy selection, refresh.
          Sized for touch on mobile (min 44px tap targets). */}
      <div className="absolute top-1 right-1 z-10 flex gap-1">
        <button
          onClick={scrollUp}
          title="Scroll up (Page Up)"
          className="p-2 md:p-1 rounded-lg md:rounded bg-gray-800/80 hover:bg-gray-700 active:bg-gray-600 text-gray-400 hover:text-gray-200 transition-colors"
        >
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 3v10M4 7l4-4 4 4" />
          </svg>
        </button>
        <button
          onClick={scrollDown}
          title="Scroll down (Page Down)"
          className="p-2 md:p-1 rounded-lg md:rounded bg-gray-800/80 hover:bg-gray-700 active:bg-gray-600 text-gray-400 hover:text-gray-200 transition-colors"
        >
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 13V3M4 9l4 4 4-4" />
          </svg>
        </button>
        <button
          onClick={copySelection}
          title="Copy selection — hold Shift (Windows/Linux) or Option (Mac) and drag to select; it also auto-copies on release"
          className={`p-2 md:p-1 rounded-lg md:rounded transition-colors ${
            justCopied
              ? 'bg-green-600/90 text-white'
              : 'bg-gray-800/80 hover:bg-gray-700 active:bg-gray-600 text-gray-400 hover:text-gray-200'
          }`}
        >
          {justCopied ? (
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 8l3 3 7-7" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <rect x="5" y="5" width="8" height="8" rx="1.5" />
              <path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" />
            </svg>
          )}
        </button>
        <button
          onClick={() => nudge()}
          title="Refresh terminal view"
          className="p-2 md:p-1 rounded-lg md:rounded bg-gray-800/80 hover:bg-gray-700 active:bg-gray-600 text-gray-400 hover:text-gray-200 transition-colors"
        >
          <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2v4h-4" />
            <path d="M2 14v-4h4" />
            <path d="M13.5 6A6 6 0 0 0 3.8 3.8L2 6" />
            <path d="M2.5 10a6 6 0 0 0 9.7 2.2L14 10" />
          </svg>
        </button>
      </div>
    </div>
  );
});
