function bindTablistKeyboard(tablist) {
  if (!tablist) return;
  tablist.addEventListener("keydown", (e) => {
    const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
    const idx = tabs.indexOf(document.activeElement);
    if (idx === -1) return;
    let next = -1;
    if (e.key === "ArrowRight") next = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next !== -1) {
      e.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    }
  });
}

// Interactive screenshot showcase tabs
const showcaseTabs = document.querySelectorAll("[data-showcase-tab]");
bindTablistKeyboard(showcaseTabs[0]?.closest('[role="tablist"]'));
showcaseTabs.forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = btn.getAttribute("data-showcase-tab");
    showcaseTabs.forEach((b) => {
      const isActive = b === btn;
      b.classList.toggle("active", isActive);
      b.setAttribute("aria-selected", String(isActive));
      b.setAttribute("tabindex", isActive ? "0" : "-1");
    });
    document.querySelectorAll("[data-showcase-panel]").forEach((p) => {
      p.classList.toggle("active", p.getAttribute("data-showcase-panel") === target);
    });
  });
});

// Interactive quickstart & YAML tabs
document.querySelectorAll(".code-box").forEach((box) => {
  bindTablistKeyboard(box.querySelector('[role="tablist"]'));
  box.querySelectorAll("[data-code-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-code-tab");
      box.querySelectorAll("[data-code-tab]").forEach((b) => {
        const isActive = b === btn;
        b.classList.toggle("active", isActive);
        b.setAttribute("aria-selected", String(isActive));
        b.setAttribute("tabindex", isActive ? "0" : "-1");
      });
      box.querySelectorAll("[data-code-pane]").forEach((p) => {
        p.classList.toggle("active", p.getAttribute("data-code-pane") === target);
      });
    });
  });
});

// Copy-to-clipboard buttons (rapid-click safe, with non-HTTPS/file:// fallback)
function fallbackCopyText(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

document.querySelectorAll("[data-copy-btn]").forEach((btn) => {
  const origLabel = btn.dataset.copyLabel || btn.textContent;
  const copiedLabel = btn.dataset.copiedLabel || "Copied!";
  btn.dataset.copyLabel = origLabel;
  let resetTimer = null;

  const markCopied = () => {
    clearTimeout(resetTimer);
    btn.textContent = copiedLabel;
    resetTimer = setTimeout(() => {
      btn.textContent = origLabel;
      resetTimer = null;
    }, 1400);
  };

  btn.addEventListener("click", () => {
    const box = btn.closest(".code-box");
    const activePane = box?.querySelector(".code-pane.active pre") || box?.querySelector("pre");
    if (!activePane) return;
    const text = activePane.textContent.trim();
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(markCopied).catch(() => {
        if (fallbackCopyText(text)) markCopied();
      });
    } else if (fallbackCopyText(text)) {
      markCopied();
    }
  });
});
