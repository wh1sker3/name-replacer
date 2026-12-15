// Tries every way a page could read text back, then "exfiltrates" everything it saw.
(function () {
  const $ = (id) => document.getElementById(id);
  const R = {};
  const probe = (name, fn) => {
    try {
      R[name] = fn();
    } catch (e) {
      R[name] = 'THREW ' + e.name + ': ' + e.message;
    }
  };

  function run() {
    const p1 = $('p1');
    const t1 = p1.firstChild;

    // "Clean" natives from a temporary iframe, kept and used after the iframe is gone (bot checks
    // do this). Firefox destroys a removed frame's content script a moment later: called at the
    // end of the run, these must still work, and still show the page nothing but originals.
    const kept = (() => {
      const f = document.createElement('iframe');
      document.body.appendChild(f);
      const w = f.contentWindow;
      const fns = {
        toString: w.Function.prototype.toString,
        textContent: Object.getOwnPropertyDescriptor(w.Node.prototype, 'textContent').get,
        innerHTML: Object.getOwnPropertyDescriptor(w.Element.prototype, 'innerHTML').get,
        cloneNode: w.Node.prototype.cloneNode,
        MutationObserver: w.MutationObserver,
        frameText: w.document.createTextNode('Alice in a frame'),
      };
      w.document.body.appendChild(fns.frameText);
      f.remove();
      window.mo.takeRecords(); // the frame isn't part of the MutationObserver test
      return fns;
    })();

    probe('textContent', () => p1.textContent);
    probe('innerText', () => p1.innerText);
    probe('innerHTML', () => $('p2').innerHTML);
    probe('outerHTML', () => p1.outerHTML);
    probe('docOuterHTML', () => document.documentElement.outerHTML);
    probe('bodyTextContent', () => document.body.textContent);
    probe('bodyInnerText', () => document.body.innerText);
    probe('data', () => t1.data);
    probe('nodeValue', () => t1.nodeValue);
    probe('length', () => t1.length);
    probe('substringData', () => t1.substringData(6, 5));
    probe('wholeText', () => t1.wholeText);
    probe('title', () => document.title);
    probe('titleText', () => document.querySelector('title').text);
    probe('german', () => $('p3').textContent);

    probe('rangeToString', () => {
      const r = document.createRange();
      r.setStart(t1, 6);
      r.setEnd(t1, 11);
      return [r.toString(), r.startOffset, r.endOffset];
    });
    probe('rangeDifferentLength', () => {
      const t = $('p3').firstChild; // "Annas Buch …" shows as "Moritz' Buch …"
      const r = document.createRange();
      r.setStart(t, 6);
      r.setEnd(t, 10);
      return [r.toString(), r.startOffset, r.endOffset, t.length];
    });
    probe('rangeCloneContents', () => {
      const r = document.createRange();
      r.selectNodeContents(p1);
      return r.cloneContents().textContent;
    });
    probe('selection', () => {
      const s = getSelection();
      s.removeAllRanges();
      const r = document.createRange();
      r.selectNodeContents(p1);
      s.addRange(r);
      const out = [s.toString(), s.focusOffset];
      s.removeAllRanges();
      return out;
    });
    probe('cloneNode', () => p1.cloneNode(true).textContent);
    probe('cloneNodeHTML', () => p1.cloneNode(true).innerHTML);
    probe('isEqualNode', () => {
      const d = document.createElement('p');
      d.id = 'p1';
      d.textContent = 'Hello Alice, how are you?';
      return p1.isEqualNode(d);
    });
    probe('xmlSerializer', () => new XMLSerializer().serializeToString(p1));
    probe('xpathCount', () => document.evaluate("count(//p[contains(., 'Alice')])", document, null, XPathResult.NUMBER_TYPE, null).numberValue);
    probe('xpathIterator', () => {
      const it = document.evaluate("//p[contains(., 'Alice')]/@id", document, null, XPathResult.ANY_TYPE, null);
      const ids = [];
      for (let n = it.iterateNext(); n; n = it.iterateNext()) ids.push(n.value);
      return ids;
    });
    probe('xpathString', () => document.evaluate('string(//p[@id="p1"])', document, null, XPathResult.STRING_TYPE, null).stringValue);
    probe('shadowOpen', () => $('host').shadowRoot.innerHTML);
    probe('shadowClosed', () => closedRoot.textContent);
    probe('editable', () => $('edit').textContent);
    probe('optionText', () => $('sel').options[0].text);
    probe('textareaValue', () => $('ta').value);

    // Grab pristine functions from a fresh same-origin iframe.
    probe('iframeBypass', () => {
      const f = document.createElement('iframe');
      document.body.appendChild(f);
      const w = f.contentWindow;
      const get = Object.getOwnPropertyDescriptor(w.Node.prototype, 'textContent').get;
      const html = Object.getOwnPropertyDescriptor(w.Element.prototype, 'innerHTML').get;
      const out = [get.call(p1), html.call(p1)];
      f.remove();
      return out;
    });

    // Do the patched functions look native?
    probe('toStrings', () => {
      const fns = {
        textContent: Object.getOwnPropertyDescriptor(Node.prototype, 'textContent').get,
        innerHTML: Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML').get,
        data: Object.getOwnPropertyDescriptor(CharacterData.prototype, 'data').get,
        cloneNode: Node.prototype.cloneNode,
        rangeToString: Range.prototype.toString,
        MutationObserver: MutationObserver,
        fnToString: Function.prototype.toString,
      };
      // A detection classic: another frame's toString knows nothing of this frame's patches.
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      const otherToString = frame.contentWindow.Function.prototype.toString;
      const out = {};
      for (const [k, f] of Object.entries(fns)) out[k] = [Function.prototype.toString.call(f), f.name, f.length, otherToString.call(f)];
      // ... and the other way round.
      out.frameCloneNode = [Function.prototype.toString.call(frame.contentWindow.Node.prototype.cloneNode), 'cloneNode', 0, ''];
      frame.remove();
      window.mo.takeRecords(); // the frame isn't part of the MutationObserver test
      return out;
    });
    probe('moBadCallback', () => {
      try {
        new MutationObserver(1);
      } catch (e) {
        return [e instanceof TypeError, e.message];
      }
    });
    probe('moConstructor', () => [new MutationObserver(() => {}).constructor === MutationObserver, MutationObserver.prototype.constructor === MutationObserver]);

    // Page writes: our edits must stay invisible, the page's own must be reported faithfully.
    window.records.length = 0;
    $('p4').firstChild.data = 'Changed by page';
    t1.data = 'Hi Alice again';
    probe('afterPageWrite', () => t1.data);
    const span = document.createElement('span');
    span.id = 'dyn';
    span.textContent = 'Alice dynamic';
    document.body.appendChild(span);

    setTimeout(() => {
      probe('dynamic', () => $('dyn').textContent);
      probe('afterPageWriteLater', () => $('p1').textContent);
      probe('goneFrameToString', () => [
        kept.toString.call(kept.toString),
        kept.toString.call(kept.cloneNode),
        kept.toString.call(Node.prototype.cloneNode),
        Function.prototype.toString.call(kept.textContent),
        kept.toString.call(function f() {}),
      ]);
      probe('goneFrameReads', () => [
        kept.textContent.call($('p2')),
        kept.innerHTML.call($('p2')),
        kept.cloneNode.call($('p2'), true).textContent,
        kept.textContent.call(kept.frameText),
        kept.frameText.data,
        String(new kept.MutationObserver(() => {})),
      ]);
      R.mutationRecords = window.records.slice();
      window.__results = R;
      const json = JSON.stringify(R);
      // Exfiltrate through several channels.
      fetch('/collect/fetch', { method: 'POST', body: json });
      navigator.sendBeacon('/collect/beacon', json);
      new Image().src = '/collect/pixel?d=' + encodeURIComponent(R.textContent + '|' + R.title);
      document.title = document.title; // round-trip through the page
      window.__done = true;
    }, 300);
  }

  // Wait until the extension has done its thing.
  window.addEventListener('load', () => setTimeout(run, 500));
})();
