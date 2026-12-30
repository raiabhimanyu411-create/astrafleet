import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

// Paper version of a page. While it is mounted, printing (also Ctrl+P) gives only this sheet: App.css, ".print-sheet".
// usePrint(title, <Doc />) → { sheet, print }. print() prints that; print(title, <Other />) prints another document once.
export function usePrint(title = "", content = null) {
  const [once, setOnce] = useState(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    if (!asked) return undefined;
    const before = document.title;
    // The browser offers the page title as the name of the PDF.
    document.title = once?.title || title;
    const done = () => { document.title = before; setOnce(null); };
    window.addEventListener("afterprint", done, { once: true });
    window.print();
    return () => { window.removeEventListener("afterprint", done); document.title = before; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked]);
  const node = once ? once.content : content;
  return {
    sheet: node ? createPortal(<div className="print-sheet">{node}</div>, document.body) : null,
    print: (otherTitle, other) => { setOnce(other ? { title: otherTitle, content: other } : null); setAsked(count => count + 1); }
  };
}
