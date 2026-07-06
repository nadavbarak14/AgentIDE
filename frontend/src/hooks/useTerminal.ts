import { useRef, useCallback, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import { copyToClipboard } from '../utils/clipboard';

interface UseTerminalOptions {
  onData?: (data: string) => void;
  onResize?: (cols: number, rows: number) => void;
}

// Clipboard provider for xterm's OSC 52 handler. A program on the (cloud)
// machine can emit `ESC ] 52 ; c ; <base64> BEL` to set THIS browser's
// clipboard — the standard remote→local clipboard bridge. xterm's default
// provider uses navigator.clipboard, which is undefined over plain HTTP, so
// the forward silently fails. This provider routes through copyToClipboard,
// which falls back to execCommand and therefore works over HTTP too.
const httpSafeClipboardProvider = {
  async readText(selection: 'c' | 'p'): Promise<string> {
    if (selection !== 'c' || !navigator.clipboard?.readText) return '';
    try {
      return await navigator.clipboard.readText();
    } catch {
      return '';
    }
  },
  async writeText(selection: 'c' | 'p', text: string): Promise<void> {
    if (selection !== 'c') return;
    await copyToClipboard(text);
  },
};

export function useTerminal(options: UseTerminalOptions = {}) {
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Buffer data that arrives before xterm.js is initialized, so nothing is lost
  const pendingWritesRef = useRef<Array<string | ArrayBuffer | Uint8Array>>([]);
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  const isScrolledUpRef = useRef(false);

  const initTerminal = useCallback((container: HTMLDivElement | null) => {
    if (!container) return;
    containerRef.current = container;

    if (terminalRef.current) {
      terminalRef.current.dispose();
    }

    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: 'Menlo, Monaco, "Courier New", monospace',
      theme: {
        background: '#1a1b26',
        foreground: '#a9b1d6',
        cursor: '#c0caf5',
        selectionBackground: '#33467c',
      },
      scrollback: 10000,
      convertEol: true,
      allowProposedApi: true,
      // Let users force a text selection even while the running app (Claude
      // Code) has mouse reporting on. On macOS the modifier is Option/Alt
      // (this flag is required for it); on Windows/Linux it's Shift.
      macOptionClickForcesSelection: true,
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    // Pass the HTTP-safe provider so OSC 52 clipboard forwarding reaches the
    // local browser clipboard even when served over plain HTTP.
    const clipboardAddon = new ClipboardAddon(undefined, httpSafeClipboardProvider);
    terminal.loadAddon(clipboardAddon);

    // Let certain key combos pass through xterm to global handlers.
    terminal.attachCustomKeyEventHandler((arg) => {
      if (arg.type !== 'keydown') return true;
      // Ctrl+. → global prefix chord handler
      if (arg.key === '.' && arg.ctrlKey && !arg.shiftKey && !arg.altKey && !arg.metaKey) {
        return false;
      }
      // Ctrl+Shift+F → project search
      if (arg.key === 'F' && arg.ctrlKey && arg.shiftKey && !arg.altKey && !arg.metaKey) {
        return false;
      }
      return true;
    });

    terminal.open(container);
    terminal.options.scrollSensitivity = 5;     // lines per mouse wheel tick
    terminal.options.fastScrollSensitivity = 10; // lines per Alt+wheel tick
    fitAddon.fit();

    terminal.onData((data) => options.onData?.(data));
    // Guard: ignore obviously-degenerate resize events. When the page is
    // transitioning (panel reflow, tab unhide, container briefly collapsed)
    // fit() can propose cols≈5; if we forward that to the PTY, the agent
    // wraps every subsequent line at 5 columns and that wrapping is
    // permanently baked into the scrollback. Anything under MIN_COLS is
    // almost certainly a transient measurement, not a real terminal.
    const MIN_COLS = 20;
    terminal.onResize(({ cols, rows }) => {
      if (cols < MIN_COLS) return;
      options.onResize?.(cols, rows);
    });

    // Track scroll position for scroll-to-bottom button and auto-scroll gating
    terminal.onScroll(() => {
      const maxScroll = terminal.buffer.active.length - terminal.rows;
      const atBottom = terminal.buffer.active.viewportY >= maxScroll - 1;
      isScrolledUpRef.current = !atBottom;
      setIsScrolledUp(!atBottom);
    });

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    // Flush any data that arrived before the terminal was ready
    if (pendingWritesRef.current.length > 0) {
      for (const chunk of pendingWritesRef.current) {
        if (typeof chunk === 'string') {
          terminal.write(chunk);
        } else {
          terminal.write(new Uint8Array(chunk instanceof ArrayBuffer ? chunk : chunk));
        }
      }
      pendingWritesRef.current = [];
      terminal.scrollToBottom();
    }

    // Debounced resize handler — re-fit terminal when container size changes.
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let lastWidth = container.offsetWidth;
    let lastHeight = container.offsetHeight;

    const MIN_FIT_WIDTH = 100; // px — below this, container is mid-transition or collapsed
    const resizeObserver = new ResizeObserver(() => {
      const w = container.offsetWidth;
      const h = container.offsetHeight;
      if (Math.abs(w - lastWidth) < 2 && Math.abs(h - lastHeight) < 2) return;
      lastWidth = w;
      lastHeight = h;

      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        // Skip fit when the container is too small to produce a sensible
        // measurement — prevents poisoning the PTY with tiny cols.
        if (container.offsetWidth < MIN_FIT_WIDTH) return;
        fitAddon.fit();
      }, 50);
    });
    resizeObserver.observe(container);

    // Heartbeat: periodically call fit() and nudge the PTY to force a redraw.
    // fit() alone no-ops when container dimensions haven't changed, but TUI apps
    // (vim, htop, etc.) can still drift. The nudge shrinks by 1 col then restores,
    // which triggers SIGWINCH and forces the app to repaint.
    // Skip when the terminal is focused (user is typing / agent awaiting input).
    const heartbeat = setInterval(() => {
      if (container.offsetWidth < MIN_FIT_WIDTH) return;
      fitAddon.fit();
      const t = terminalRef.current;
      if (t && t.cols >= MIN_COLS && !container.contains(document.activeElement)) {
        options.onResize?.(t.cols - 1, t.rows);
        setTimeout(() => options.onResize?.(t.cols, t.rows), 80);
      }
    }, 60000);

    return () => {
      clearInterval(heartbeat);
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeObserver.disconnect();
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, []); // stable ref — options are captured at first call

  const write = useCallback((data: string | ArrayBuffer | Uint8Array) => {
    const terminal = terminalRef.current;
    if (!terminal) {
      // Buffer data until terminal is initialized — prevents silent data loss
      pendingWritesRef.current.push(data);
      return;
    }
    // Only auto-scroll if user hasn't scrolled up — respect their reading position.
    // Uses a ref (not state) because write() fires rapidly and state would be stale.
    const scrollCb = isScrolledUpRef.current ? undefined : () => {
      terminal.scrollToBottom();
    };
    if (typeof data === 'string') {
      terminal.write(data, scrollCb);
    } else {
      terminal.write(new Uint8Array(data), scrollCb);
    }
  }, []);

  const fit = useCallback(() => {
    fitAddonRef.current?.fit();
  }, []);

  const clear = useCallback(() => {
    terminalRef.current?.clear();
  }, []);

  const reset = useCallback(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.reset();
    fitAddonRef.current?.fit();
  }, []);

  const nudge = useCallback(() => {
    const container = containerRef.current;
    if (container && container.offsetWidth < 100) return;
    fitAddonRef.current?.fit();
    const t = terminalRef.current;
    if (t && t.cols >= 20) {
      options.onResize?.(t.cols - 1, t.rows);
      setTimeout(() => options.onResize?.(t.cols, t.rows), 80);
    }
  }, []);

  const focus = useCallback(() => {
    terminalRef.current?.focus();
  }, []);

  const setFontSize = useCallback((size: number) => {
    if (terminalRef.current) {
      terminalRef.current.options.fontSize = size;
      fitAddonRef.current?.fit();
    }
  }, []);

  const scrollToBottom = useCallback(() => {
    terminalRef.current?.scrollToBottom();
    isScrolledUpRef.current = false;
    setIsScrolledUp(false);
  }, []);

  return {
    initTerminal,
    write,
    fit,
    nudge,
    clear,
    reset,
    focus,
    setFontSize,
    scrollToBottom,
    isScrolledUp,
    terminal: terminalRef,
  };
}
