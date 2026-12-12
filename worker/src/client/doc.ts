// Progressive enhancement for the markdown shell: wide tables get their own
// scroll container so they never stretch the prose column, the "on this page"
// outline follows the section being read, every code block gets a copy button,
// and the raw-markdown view gets one for the whole source.

// A module, so `main` stays local to this file instead of a global shared by the
// other client scripts when they are typechecked together.
export {};

function main() {
  // GFM tables arrive wrapped from the server; this only catches raw HTML tables.
  for (const table of document.querySelectorAll("article table")) {
    if (table.parentElement?.classList.contains("scroll")) continue;
    const wrapper = document.createElement("div");
    wrapper.className = "scroll";
    table.parentNode!.insertBefore(wrapper, table);
    wrapper.appendChild(table);
  }

  if (navigator.clipboard) {
    function copyButton(className: string, label: string, text: () => string): HTMLButtonElement {
      const button = document.createElement("button");
      button.className = className;
      button.type = "button";
      button.textContent = label;
      button.addEventListener("click", () => {
        navigator.clipboard.writeText(text()).then(() => {
          button.textContent = "Copied";
          setTimeout(() => {
            button.textContent = label;
          }, 1400);
        });
      });
      return button;
    }

    for (const code of document.querySelectorAll<HTMLElement>("article .codeblock>pre>code")) {
      code.parentNode!.parentNode!.appendChild(copyButton("copy", "Copy", () => code.textContent ?? ""));
    }

    const source = document.getElementById("raw-src");
    const actions = document.querySelector(".doc-actions");
    // Shown by CSS only while the source is on screen: copying is something you do
    // to the Markdown you are looking at. It goes in before the toggle, so the
    // toggle keeps its place at the edge and a second click on it switches back.
    if (source && actions) {
      actions.insertBefore(copyButton("act copy-src", "Copy", () => source.textContent ?? ""), actions.firstChild);
    }
  }

  // Run after DOM mutations so initial geometry reads don't force an extra layout.
  trackOutline();
}

// Marks the outline entry for the section under the reader's eyes. The marker
// itself is one CSS-drawn bar on the list; it slides because all this does is
// move --y / --h to the current link.
function trackOutline() {
  const list = document.querySelector<HTMLElement>(".toc ul");
  if (!list) return;
  const links = Array.from(list.querySelectorAll<HTMLAnchorElement>("a"));
  const sections = links.map((link) => document.getElementById(link.getAttribute("href")!.slice(1)));
  // a heading counts as "being read" once it has scrolled up to here
  const line = 120;
  let current = -1;
  let queued = false;

  function update() {
    queued = false;
    // the outline column is hidden on narrow screens; nothing to move there
    if (!list!.offsetParent) return;
    let next = -1;
    sections.forEach((section, i) => {
      if (section && section.getBoundingClientRect().top <= line) next = i;
    });
    // the last sections of a page can be too short to ever reach the line
    const page = document.documentElement;
    if (scrollY > 0 && innerHeight + scrollY >= page.scrollHeight - 2) next = sections.length - 1;
    if (next === current) return;
    const link = links[next];
    const y = link?.offsetTop ?? 0;
    const h = link?.offsetHeight ?? 0;
    links[current]?.removeAttribute("aria-current");
    current = next;
    link?.setAttribute("aria-current", "location");
    list!.style.setProperty("--y", `${y}px`);
    list!.style.setProperty("--h", `${h}px`);
  }

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(update);
  }
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule);
  update();
}

main();
