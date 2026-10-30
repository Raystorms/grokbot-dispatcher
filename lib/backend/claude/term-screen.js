/**
 * A small terminal screen: enough of a VT100/xterm to know what a full-screen TUI (Claude Code's, attached under a
 * pseudo-terminal, remote-control.js) shows. It keeps a grid of characters and handles what that TUI draws with:
 * text, CR / LF / BS / TAB, cursor moves (CUU, CUD, CUF, CUB, CNL, CPL, CHA, VPA, CUP), erases (ED, EL, ECH), and the
 * alternate screen; colours, modes, OSC strings and every other sequence are skipped. One cell per code point (wide
 * characters take one cell too), so a row's text is right for matching words, if not for measuring columns.
 */

const ESC = "\x1b";

/**
 * @param {{ cols?: number, rows?: number }} [size]
 * @returns {{ write: (text: string) => void, lines: () => string[], text: () => string, cursor: () => { row: number, col: number } }}
 */
export function createScreen({ cols = 160, rows = 50 } = {}) {
  const blank = () => Array.from({ length: cols }, () => " ");
  let grid = Array.from({ length: rows }, blank);
  let row = 0;
  let col = 0;
  /** An escape sequence cut off at the end of the last write. */
  let pending = "";

  const clampRow = (r) => Math.max(0, Math.min(rows - 1, r));
  const clampCol = (c) => Math.max(0, Math.min(cols - 1, c));
  const lineFeed = () => {
    if (row < rows - 1) row += 1;
    else {
      grid.shift();
      grid.push(blank());
    }
  };
  const put = (ch) => {
    if (col >= cols) {
      col = 0;
      lineFeed();
    }
    grid[row][col] = ch;
    col += 1;
  };
  const eraseLine = (mode) => {
    const line = grid[row];
    const [from, to] = mode === 1 ? [0, col + 1] : mode === 2 ? [0, cols] : [col, cols];
    for (let c = Math.max(0, from); c < Math.min(cols, to); c++) line[c] = " ";
  };
  const eraseScreen = (mode) => {
    if (mode === 2 || mode === 3) {
      grid = Array.from({ length: rows }, blank);
      return;
    }
    if (mode === 1) {
      for (let r = 0; r < row; r++) grid[r] = blank();
      eraseLine(1);
      return;
    }
    eraseLine(0);
    for (let r = row + 1; r < rows; r++) grid[r] = blank();
  };

  /** One CSI sequence: `params` (digits and `;`, maybe a leading `?`/`>`/`<`/`=`), `final` its letter. */
  const csi = (params, final) => {
    const priv = /^[?>=<]/.test(params);
    const nums = (priv ? params.slice(1) : params).split(";").map((n) => (n === "" ? NaN : Number(n)));
    const n = (i = 0, d = 1) => (Number.isFinite(nums[i]) && nums[i] > 0 ? nums[i] : d);
    if (priv) {
      // The alternate screen: a fresh, empty one either way.
      if ((final === "h" || final === "l") && /(^|;)(1049|1047|47)(;|$)/.test(params.slice(1))) {
        grid = Array.from({ length: rows }, blank);
        row = 0;
        col = 0;
      }
      return;
    }
    switch (final) {
      case "A": row = clampRow(row - n()); break;
      case "B": row = clampRow(row + n()); break;
      case "C": col = clampCol(col + n()); break;
      case "D": col = clampCol(col - n()); break;
      case "E": row = clampRow(row + n()); col = 0; break;
      case "F": row = clampRow(row - n()); col = 0; break;
      case "G": col = clampCol(n() - 1); break;
      case "d": row = clampRow(n() - 1); break;
      case "H":
      case "f": row = clampRow(n(0) - 1); col = clampCol(n(1) - 1); break;
      case "J": eraseScreen(Number.isFinite(nums[0]) ? nums[0] : 0); break;
      case "K": eraseLine(Number.isFinite(nums[0]) ? nums[0] : 0); break;
      case "X": for (let c = col; c < Math.min(cols, col + n()); c++) grid[row][c] = " "; break;
      default: break;
    }
  };

  function write(text) {
    const s = pending + String(text ?? "");
    pending = "";
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === ESC) {
        const next = s[i + 1];
        if (next === undefined) {
          pending = s.slice(i);
          return;
        }
        if (next === "[") {
          const m = /^\x1b\[([0-9;?>=<]*)[ -/]*([@-~])/.exec(s.slice(i));
          if (!m) {
            // Cut off mid-sequence (or not a sequence at all): kept for the next write, unless it is far too long.
            if (s.length - i < 64) pending = s.slice(i);
            return;
          }
          csi(m[1], m[2]);
          i += m[0].length;
          continue;
        }
        if (next === "]" || next === "P" || next === "_" || next === "^") {
          // OSC / DCS / APC / PM: up to BEL or ST.
          const rest = s.slice(i + 2);
          const end = rest.search(/\x07|\x1b\\/);
          if (end < 0) {
            if (rest.length < 4096) pending = s.slice(i);
            return;
          }
          i += 2 + end + (rest[end] === "\x07" ? 1 : 2);
          continue;
        }
        // A two- or three-byte escape (charset selection, keypad mode, save/restore cursor): skipped.
        i += /[()*+#%]/.test(next) ? 3 : 2;
        continue;
      }
      const code = ch.codePointAt(0);
      const width = code > 0xffff ? 2 : 1;
      if (ch === "\r") col = 0;
      else if (ch === "\n") lineFeed();
      else if (ch === "\b") col = Math.max(0, col - 1);
      else if (ch === "\t") col = clampCol((Math.floor(col / 8) + 1) * 8);
      else if (code >= 0x20 && code !== 0x7f) put(String.fromCodePoint(code));
      i += width;
    }
  }

  return {
    write,
    lines: () => grid.map((line) => line.join("").replace(/\s+$/, "")),
    text: () => grid.map((line) => line.join("").replace(/\s+$/, "")).join("\n"),
    cursor: () => ({ row, col }),
  };
}
