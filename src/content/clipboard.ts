/**
 * Copy / drag: the browser serializes the selection after the event, so we show the
 * originals for that moment and put the replacements back before the next paint.
 * Nothing the page can observe: its listeners would read originals anyway, and
 * MutationObservers don't see our writes.
 */
import { ourWrite } from './observers.ts';
import { hasAny, reapply, registeredUnder, replToOrig, revertTemporarily, entryOf } from './registry.ts';

export function installClipboard(mode: () => 'original' | 'displayed') {
  const onCopy = () => {
    if (mode() !== 'original' || !hasAny()) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return;
    const roots: Node[] = [];
    for (let i = 0; i < sel.rangeCount; i++) roots.push(sel.getRangeAt(i).commonAncestorContainer);
    const nodes = registeredUnder(roots);
    if (!nodes.length) return;

    const before = {
      a: sel.anchorNode,
      ao: sel.anchorOffset,
      f: sel.focusNode,
      fo: sel.focusOffset,
    };
    const toOrig = (n: Node, o: number) => (n.nodeType === Node.TEXT_NODE && entryOf(n as Text) ? replToOrig(n as Text, o) : o);
    const during = { ao: toOrig(before.a, before.ao), fo: toOrig(before.f, before.fo) };

    const reverted: Text[] = [];
    ourWrite(() => {
      for (const n of nodes) if (revertTemporarily(n)) reverted.push(n);
    });
    trySelect(sel, before.a, during.ao, before.f, during.fo);

    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      ourWrite(() => reverted.forEach(reapply));
      trySelect(sel, before.a, before.ao, before.f, before.fo);
    };
    requestAnimationFrame(release);
    setTimeout(release, 250); // background tabs don't run rAF
  };
  window.addEventListener('copy', onCopy, true);
  window.addEventListener('dragstart', onCopy, true);
}

function trySelect(sel: Selection, a: Node, ao: number, f: Node, fo: number) {
  try {
    if (sel.anchorNode !== a || sel.anchorOffset !== ao || sel.focusNode !== f || sel.focusOffset !== fo) {
      sel.setBaseAndExtent(a, ao, f, fo);
    }
  } catch {
    /* nodes changed */
  }
}
