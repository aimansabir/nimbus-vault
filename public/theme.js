// Applies the saved theme (dark by default) before the page paints.
document.documentElement.dataset.theme = localStorage.getItem("nv-theme") || "dark";
