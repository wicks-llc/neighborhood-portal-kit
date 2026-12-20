(function () {
  var pref = "auto";
  try {
    var saved = localStorage.getItem("oakridge_theme");
    if (saved === "light" || saved === "dark" || saved === "auto") pref = saved;
  } catch (_) {}
  var sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  var resolved = pref === "auto" ? (sysDark ? "dark" : "light") : pref;
  document.documentElement.setAttribute("data-theme-pref", pref);
  document.documentElement.setAttribute("data-theme", resolved);
  try {
    if (localStorage.getItem("oakridge_size") === "large") {
      document.documentElement.setAttribute("data-size", "large");
    }
  } catch (_) {}
})();
