// Decides, before first paint, whether the markdown shell plays its entrance.
//
// The shell fades the article in on arrival (see DOC_CSS). That is welcome once
// and a nuisance every other time, so `still` on <html> switches it off when:
//   - the page was reloaded or restored from history — live reload does a
//     location.reload() on every publish, usually with the reader mid-document;
//   - the browser is already cross-fading from the previous page of the share
//     (a cross-document view transition), where a second animation on top would
//     only make the text arrive twice.
// Inlined in <head> so the class is set before anything renders. With JS off the
// entrance simply plays.

// A module, so `main` stays local to this file instead of a global shared by the
// other client scripts when they are typechecked together.
export {};

function main() {
  const root = document.documentElement;
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (navigation && navigation.type !== "navigate") root.className = "still";
  addEventListener("pagereveal", (event) => {
    if ((event as Event & { viewTransition?: unknown }).viewTransition) root.className = "still";
  });
}

try {
  main();
} catch {
  // an old browser without the Navigation Timing API just plays the entrance
}
