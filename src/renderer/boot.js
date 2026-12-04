// Runs before viewer.mjs: turns on the editing features pdf.js ships disabled,
// and stops it from loading its demo PDF at startup.
document.addEventListener("webviewerloaded", () => {
  const options = window.PDFViewerApplicationOptions;
  const set = {
    disablePreferences: true,
    defaultUrl: "",
    disableRange: true,
    disableStream: true,
    disableHistory: true,
    enableSignatureEditor: true,
    enableSplitMerge: true,
    enableMerge: true,
    enableComment: true,
    enableHighlightFloatingButton: true,
    enableUpdatedAddImage: true,
    enableAltText: false,
    enablePermissions: false,
    externalLinkTarget: 2, // new window -> handed to the OS browser by the main process
    sidebarViewOnLoad: 1, // thumbnails
    // The app's language (View › Language), not the system's: see strings.mjs.
    localeProperties: { lang: { en: "en-US", fr: "fr" }[window.pdfstar?.language()] ?? "en-US" },
  };
  // Last scroll mode the user picked (vertical / horizontal…), kept across launches.
  try {
    const mode = localStorage.getItem("pdfstar.scrollMode");
    if (mode !== null) set.scrollModeOnLoad = Number(mode);
  } catch {}
  for (const [key, value] of Object.entries(set)) options.set(key, value);
});
