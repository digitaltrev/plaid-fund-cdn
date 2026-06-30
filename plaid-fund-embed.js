(function () {
  const BUILD = "2026-06-30-b";
  console.log("[PF] plaid-fund-embed.js loaded, build:", BUILD);

  // The Plaid Link drop-in. Loaded on demand the first time a button is clicked.
  const LINK_SDK_URL = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";

  // Backend (plaid-fund-api Worker). Override per-page with:
  //   window.PLAID_FUND_API = "https://..."   or on the button: data-api="https://..."
  const DEFAULT_API =
    (typeof window !== "undefined" && window.PLAID_FUND_API) ||
    "https://plaid-fund-api.trevor-ed3.workers.dev";

  // --- Backdrop overlay (dims page while Link is open) -----------------------
  const BACKDROP_ID = "plaid-fund-backdrop";
  const BACKDROP_Z = 2147483000;

  function showBackdrop() {
    let el = document.getElementById(BACKDROP_ID);
    if (!el) {
      el = document.createElement("div");
      el.id = BACKDROP_ID;
      el.style.cssText = [
        "position:fixed",
        "inset:0",
        "background:rgba(0,0,0,0.6)",
        "z-index:" + BACKDROP_Z,
        "opacity:0",
        "transition:opacity 200ms ease",
      ].join(";");
      document.body.appendChild(el);
    }
    void el.offsetWidth;
    el.style.opacity = "1";
    document.body.style.overflow = "hidden";
  }

  function hideBackdrop() {
    document.body.style.overflow = "";
    const el = document.getElementById(BACKDROP_ID);
    if (!el) return;
    el.style.opacity = "0";
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 250);
  }

  function loadLinkSDK() {
    return new Promise((resolve, reject) => {
      if (window.Plaid) return resolve();
      console.log("[PF] loading Plaid Link SDK");
      const s = document.createElement("script");
      s.src = LINK_SDK_URL;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Failed to load Plaid Link SDK"));
      document.head.appendChild(s);
    });
  }

  async function postJSON(api, path, body) {
    const res = await fetch(api.replace(/\/$/, "") + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Request failed: " + res.status);
    return data;
  }

  /**
   * Open the funding flow.
   * options:
   *   userId       stable id for the account holder (client_user_id)
   *   legalName    the customer's legal name (required by Plaid for the debit)
   *   amount       opening deposit amount, e.g. 25 or "25.00"
   *   description  ACH statement label, <=10 chars (default "Fund Acct")
   *   destination  { accountName, routing } — the NEW account being funded (display/meta)
   *   api          backend base URL (defaults to window.PLAID_FUND_API / localhost)
   *   onSuccess(result)  result = { transfer_id, status, amount }
   *   onExit() / onError(err)
   */
  window.launchPlaidFunding = async function (options = {}) {
    const api = options.api || DEFAULT_API;
    const userId = options.userId || "user_" + Date.now();
    console.log("[PF] launchPlaidFunding", { userId, amount: options.amount, api });

    if (!options.legalName) {
      console.warn("[PF] no legalName provided — Plaid requires it for the debit");
    }

    try {
      showBackdrop();

      const [{ link_token }] = await Promise.all([
        postJSON(api, "/link/token", { userId }),
        loadLinkSDK(),
      ]);
      console.log("[PF] got link_token, opening Plaid Link");

      const handler = window.Plaid.create({
        token: link_token,
        onSuccess: async function (public_token, metadata) {
          console.log("[PF] Link success, account:", metadata.accounts && metadata.accounts[0]);
          const account = (metadata.accounts && metadata.accounts[0]) || {};
          try {
            const result = await postJSON(api, "/transfer", {
              public_token: public_token,
              account_id: account.id,
              amount: options.amount,
              legalName: options.legalName,
              userId: userId,
              description: options.description,
              destination: options.destination,
            });
            hideBackdrop();
            if (!result.ok) {
              console.warn("[PF] transfer declined:", result.reason);
              if (options.onError) options.onError(result);
              return;
            }
            console.log("[PF] transfer created:", result);
            if (options.onSuccess) options.onSuccess(result);
          } catch (err) {
            hideBackdrop();
            console.error("[PF] transfer failed:", err);
            if (options.onError) options.onError(err);
          }
        },
        onExit: function (err) {
          hideBackdrop();
          if (err) console.warn("[PF] Link exit with error:", err);
          if (options.onExit) options.onExit();
        },
      });

      handler.open();
    } catch (err) {
      hideBackdrop();
      console.error("[PF] launchPlaidFunding FAILED:", err);
      if (options.onError) options.onError(err);
    }
  };

  // --- Auto-wire [data-plaid-fund-trigger] buttons ---------------------------
  // <input data-plaid-fund-amount type="number" value="100">   <- member types amount
  // <button data-plaid-fund-trigger
  //         data-userid="acct_123"
  //         data-legal-name="Jane Customer"
  //         data-amount="25.00"               <- fallback if no amount input
  //         data-amount-input="#myAmount"     <- optional: explicit input selector
  //         data-account-name="New Checking"
  //         data-routing="011000015"
  //         data-api="https://plaid-fund-api.you.workers.dev">Fund now</button>
  // <p data-plaid-fund-status></p>            <- embed writes success/error here

  // Resolve the funding amount at click time: a linked amount input wins over
  // the static data-amount fallback.
  function resolveAmount(el) {
    let input = null;
    if (el.dataset.amountInput) input = document.querySelector(el.dataset.amountInput);
    if (!input) {
      const scope = el.closest("[data-plaid-fund]") || document;
      input = scope.querySelector("[data-plaid-fund-amount]");
    }
    if (input && input.value != null && String(input.value).trim() !== "") {
      const cleaned = String(input.value).replace(/[^0-9.]/g, "");
      if (cleaned) return cleaned;
    }
    return el.dataset.amount;
  }

  // Find a status element to render success/error into (no inline JS needed).
  function findStatus(el) {
    const scope = el.closest("[data-plaid-fund]") || document;
    return scope.querySelector("[data-plaid-fund-status]");
  }
  function setStatus(node, msg, kind) {
    if (!node) return;
    node.textContent = msg;
    node.setAttribute("data-pf-state", kind); // "ok" | "err" | ""
  }

  document.addEventListener(
    "click",
    function (e) {
      const el =
        e.target && e.target.closest
          ? e.target.closest("[data-plaid-fund-trigger]")
          : null;
      if (!el) return;
      e.preventDefault();
      const statusEl = findStatus(el);
      setStatus(statusEl, "", "");
      window.launchPlaidFunding({
        userId: el.dataset.userid,
        legalName: el.dataset.legalName,
        amount: resolveAmount(el),
        description: el.dataset.description,
        destination: {
          accountName: el.dataset.accountName,
          routing: el.dataset.routing,
        },
        api: el.dataset.api,
        onSuccess: function (r) {
          setStatus(
            statusEl,
            "✅ You're funding $" + r.amount + " — status: " + r.status,
            "ok"
          );
          el.dispatchEvent(
            new CustomEvent("plaidfund:success", { bubbles: true, detail: r })
          );
        },
        onError: function (err) {
          const d = err || {};
          setStatus(statusEl, "⚠️ " + (d.reason || d.message || "Something went wrong"), "err");
          el.dispatchEvent(
            new CustomEvent("plaidfund:error", { bubbles: true, detail: err })
          );
        },
      });
    },
    true
  );

  console.log("[PF] window.launchPlaidFunding ready; trigger delegator installed");
})();
