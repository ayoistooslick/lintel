import type { ReactNode } from "react";

/**
 * Render assistant Markdown with React elements only (no HTML injection).
 * Supports headings, paragraphs, lists, tables, block quotes, code fences,
 * inline code, bold, italic and safe links.
 */

type InlineToken =
  | { type: "text"; value: string }
  | { type: "bold"; value: string }
  | { type: "italic"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; href: string };

function safeHref(raw: string): string | null {
  try {
    const url = new URL(raw, window.location.origin);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") return url.href;
    return null;
  } catch {
    return null;
  }
}

function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let index = 0;
  const pushText = (value: string) => {
    if (value) tokens.push({ type: "text", value });
  };
  while (index < text.length) {
    const rest = text.slice(index);
    const link = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
    if (link) {
      const href = safeHref(link[2]!);
      if (href) tokens.push({ type: "link", label: link[1]!, href });
      else pushText(link[0]!);
      index += link[0]!.length;
      continue;
    }
    const code = rest.match(/^`([^`]+)`/);
    if (code) {
      tokens.push({ type: "code", value: code[1]! });
      index += code[0]!.length;
      continue;
    }
    const bold = rest.match(/^(\*\*|__)([^\n]+?)\1/);
    if (bold && bold[2]!.trim() !== "") {
      tokens.push({ type: "bold", value: bold[2]! });
      index += bold[0]!.length;
      continue;
    }
    const italic = rest.match(/^(\*|_)([^\n*_]+?)\1/);
    if (italic && italic[2]!.trim() !== "") {
      tokens.push({ type: "italic", value: italic[2]! });
      index += italic[0]!.length;
      continue;
    }
    const nextSpecial = rest.slice(1).search(/[`*_[]/);
    const length = nextSpecial === -1 ? rest.length : nextSpecial + 1;
    pushText(rest.slice(0, length));
    index += length;
  }
  return tokens;
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return tokenizeInline(text).map((token, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (token.type) {
      case "bold":
        return (
          <strong key={key} className="font-semibold text-mist">
            {renderInline(token.value, key)}
          </strong>
        );
      case "italic":
        return (
          <em key={key} className="italic">
            {renderInline(token.value, key)}
          </em>
        );
      case "code":
        return (
          <code key={key} className="rounded bg-ink-800 px-1 py-0.5 font-mono text-[0.85em] text-mist">
            {token.value}
          </code>
        );
      case "link":
        return (
          <a
            key={key}
            href={token.href}
            target={token.href.startsWith("mailto:") ? undefined : "_blank"}
            rel="noopener noreferrer"
            className="break-words text-accent underline decoration-accent/40 underline-offset-2 hover:text-accent-hover"
          >
            {token.label}
          </a>
        );
      default:
        return token.value;
    }
  });
}

function splitTableRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|")) row = row.slice(0, -1);
  return row.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function isTableStart(lines: string[], index: number): boolean {
  return (
    index + 1 < lines.length &&
    lines[index]!.includes("|") &&
    lines[index + 1]!.includes("-") &&
    isTableSeparator(lines[index + 1]!)
  );
}

function isBlockStart(line: string): boolean {
  return (
    /^```/.test(line) ||
    /^#{1,4}\s+/.test(line) ||
    /^>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+[.)]\s+/.test(line) ||
    /^(\*\*\*|---|___)\s*$/.test(line)
  );
}

function renderBlocks(text: string): ReactNode[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "") {
      i += 1;
      continue;
    }

    // Fenced code block.
    if (/^```/.test(trimmed)) {
      const language = trimmed.slice(3).trim();
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !/^```/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <div key={`code-${key++}`} className="min-w-0">
          {language ? (
            <div className="mb-1 font-mono text-[10px] uppercase tracking-wide text-faint">{language}</div>
          ) : null}
          <pre className="overflow-x-auto rounded-md border border-line bg-ink-950 p-3 font-mono text-xs leading-relaxed text-mist">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Table.
    if (isTableStart(lines, i)) {
      const header = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      blocks.push(
        <div key={`table-${key++}`} className="min-w-0 overflow-x-auto rounded-md border border-line">
          <table className="w-full border-collapse text-left text-xs sm:text-sm">
            <thead className="bg-ink-850">
              <tr>
                {header.map((cell, cellIndex) => (
                  <th key={cellIndex} className="whitespace-nowrap border-b border-line px-3 py-2 font-medium text-mist">
                    {renderInline(cell, `th-${cellIndex}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex} className="border-b border-line/50 last:border-b-0">
                  {header.map((_, cellIndex) => (
                    <td key={cellIndex} className="whitespace-nowrap px-3 py-1.5 align-top text-haze">
                      {renderInline(row[cellIndex] ?? "", `td-${rowIndex}-${cellIndex}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Heading.
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1]!.length;
      const content = heading[2]!;
      const common = "font-semibold tracking-tight text-mist";
      if (level === 1) {
        blocks.push(
          <h2 key={`h-${key++}`} className={`${common} text-base`}>
            {renderInline(content, `h-${key}`)}
          </h2>,
        );
      } else if (level === 2) {
        blocks.push(
          <h3 key={`h-${key++}`} className={`${common} text-[15px]`}>
            {renderInline(content, `h-${key}`)}
          </h3>,
        );
      } else {
        blocks.push(
          <h4 key={`h-${key++}`} className={`${common} text-sm`}>
            {renderInline(content, `h-${key}`)}
          </h4>,
        );
      }
      i += 1;
      continue;
    }

    // Horizontal rule.
    if (/^(\*\*\*|---|___)\s*$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${key++}`} className="border-line" />);
      i += 1;
      continue;
    }

    // Block quote.
    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quote.push(lines[i]!.replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote key={`quote-${key++}`} className="border-l-2 border-signal/50 pl-3 text-haze">
          <Markdown text={quote.join("\n")} />
        </blockquote>,
      );
      continue;
    }

    // Unordered list.
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${key++}`} className="list-disc space-y-1 pl-5 marker:text-haze">
          {items.map((item, itemIndex) => (
            <li key={itemIndex} className="break-words">
              {renderInline(item, `ul-${itemIndex}`)}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list.
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*\d+[.)]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol key={`ol-${key++}`} className="list-decimal space-y-1 pl-5 marker:text-haze">
          {items.map((item, itemIndex) => (
            <li key={itemIndex} className="break-words">
              {renderInline(item, `ol-${itemIndex}`)}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph: collect ordinary lines until a blank line or another block.
    const paragraph: string[] = [];
    while (i < lines.length && lines[i]!.trim() !== "" && !isBlockStart(lines[i]!) && !isTableStart(lines, i)) {
      paragraph.push(lines[i]!);
      i += 1;
    }
    if (paragraph.length === 0) {
      paragraph.push(line);
      i += 1;
    }
    blocks.push(
      <p key={`p-${key++}`} className="break-words leading-relaxed">
        {paragraph.map((part, partIndex) => (
          <span key={partIndex}>
            {partIndex > 0 ? <br /> : null}
            {renderInline(part, `p-${key}-${partIndex}`)}
          </span>
        ))}
      </p>,
    );
  }
  return blocks;
}

export function Markdown({ text, className = "" }: { text: string; className?: string }) {
  if (!text.trim()) return null;
  return <div className={`space-y-2 text-sm text-mist ${className}`}>{renderBlocks(text)}</div>;
}
