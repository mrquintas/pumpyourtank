/* Aplica o tema antes de a página ser desenhada (evita "flash" de cores) */
(function () {
  var t = null;
  try { t = JSON.parse(localStorage.getItem("pmt.theme")); } catch (e) { /* ignore */ }
  if (t !== "light" && t !== "dark") {
    t = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  document.documentElement.setAttribute("data-theme", t);
  var c = null;   // cor de destaque: verde (padrão), azul, violeta ou dourado
  try { c = JSON.parse(localStorage.getItem("pmt.palette")); } catch (e) { /* ignore */ }
  document.documentElement.setAttribute("data-palette", c === "azul" || c === "violeta" || c === "dourado" ? c : "verde");
})();
