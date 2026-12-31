import { createElement, useMemo, type CSSProperties, type ReactNode } from 'react';

const ALLOWED = new Set(['a', 'b', 'strong', 'i', 'em', 'u', 'code', 'pre', 'br', 'p', 'div', 'span', 'ul', 'ol', 'li', 'small']);
const DROPPED = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'object', 'svg', 'math', 'title', 'textarea']);

/** Colours are left out: authors pick them for a white page only. */
function safeStyle(element: HTMLElement): CSSProperties | undefined {
  const { textAlign, fontWeight } = element.style;
  return textAlign || fontWeight
    ? { textAlign: textAlign as CSSProperties['textAlign'], fontWeight: fontWeight as CSSProperties['fontWeight'] }
    : undefined;
}

function safeHref(value: string | null): string | undefined {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function render(nodes: NodeListOf<ChildNode>): ReactNode[] {
  return Array.from(nodes, (node, key) => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    // Must come first: a form's own fields can shadow any property read below.
    if (node instanceof HTMLFormElement) return null;
    if (!(node instanceof Element) || DROPPED.has(node.localName)) return null;
    if (node.localName === 'br') return <br key={key} />;
    const children = render(node.childNodes);
    if (!ALLOWED.has(node.localName)) return <span key={key}>{children}</span>;
    const props: Record<string, unknown> = { key, style: safeStyle(node as HTMLElement) };
    if (node.localName === 'a') {
      props.href = safeHref(node.getAttribute('href'));
      props.target = '_blank';
      props.rel = 'noopener noreferrer';
    }
    return createElement(node.localName, props, ...children);
  });
}

/**
 * Shows the light HTML packagers use in install forms.
 *
 * The text reaches us through a catalog that mirrors relay unsigned, and before
 * the user confirms the package's signature, so it must never be able to run
 * anything. It is parsed into an inert document and rebuilt from known tags.
 */
export default function HelpText({ html, className }: { html: string; className?: string }) {
  const content = useMemo(() => render(new DOMParser().parseFromString(html, 'text/html').body.childNodes), [html]);
  return <div className={className}>{content}</div>;
}
