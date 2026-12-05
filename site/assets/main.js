(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  /* ---------- syntax highlighting ---------- */

  const KEYWORDS = new Set([
    'import', 'from', 'export', 'class', 'constructor', 'private', 'public',
    'protected', 'readonly', 'async', 'await', 'return', 'new', 'throw',
    'const', 'let', 'var', 'if', 'else', 'type', 'interface', 'extends',
    'implements', 'this', 'true', 'false', 'null', 'undefined', 'void',
    'as', 'of', 'in', 'for', 'while', 'try', 'catch', 'finally', 'default',
    'switch', 'case', 'break', 'continue', 'function', 'static'
  ]);

  const escapeHtml = (text) => text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  const highlightTs = (source) => {
    let out = '';
    let i = 0;

    while (i < source.length) {
      const char = source[i];

      if (char === '/' && source[i + 1] === '/') {
        let end = source.indexOf('\n', i);
        if (end === -1) end = source.length;
        out += `<span class="tok-c">${escapeHtml(source.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      if (char === "'" || char === '"' || char === '`') {
        const quote = char;
        let end = i + 1;
        while (end < source.length) {
          if (source[end] === '\\') { end += 2; continue; }
          if (source[end] === quote) { end += 1; break; }
          end += 1;
        }
        out += `<span class="tok-s">${escapeHtml(source.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      if (/[0-9]/.test(char)) {
        let end = i + 1;
        while (end < source.length && /[0-9._]/.test(source[end])) end += 1;
        out += `<span class="tok-n">${escapeHtml(source.slice(i, end))}</span>`;
        i = end;
        continue;
      }

      if (/[A-Za-z_$]/.test(char)) {
        let end = i + 1;
        while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
        const word = source.slice(i, end);
        let className = '';
        if (KEYWORDS.has(word)) className = 'tok-k';
        else if (/^[A-Z]/.test(word) && word.length > 1) className = 'tok-t';
        out += className ? `<span class="${className}">${escapeHtml(word)}</span>` : escapeHtml(word);
        i = end;
        continue;
      }

      out += escapeHtml(char);
      i += 1;
    }

    return out;
  };

  $$('pre code[data-lang="ts"]').forEach((block) => {
    block.innerHTML = highlightTs(block.textContent);
  });

  /* ---------- clipboard ---------- */

  const copyStatus = $('#copy-status');

  const copyText = async (text) => {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Fall through to the selection-based copy for browsers that deny the API.
      }
    }
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.top = '-1000px';
    document.body.appendChild(field);
    field.select();
    document.execCommand('copy');
    field.remove();
  };

  const flashCopied = (button, label, original) => {
    button.classList.add('is-copied');
    if (label) label.textContent = 'Copied';
    clearTimeout(button._copyTimer);
    button._copyTimer = setTimeout(() => {
      button.classList.remove('is-copied');
      if (label) label.textContent = original;
    }, 1800);
  };

  $$('[data-copy]').forEach((button) => {
    const label = $('.copy-label', button);
    const original = label ? label.textContent : '';

    button.addEventListener('click', async () => {
      const value = button.getAttribute('data-copy') || '';
      try {
        await copyText(value);
      } catch {
        if (copyStatus) copyStatus.textContent = 'Copy failed. Select the command and copy it.';
        return;
      }
      flashCopied(button, label, original);
      if (copyStatus) copyStatus.textContent = `Copied ${value} to the clipboard.`;
    });
  });

  $$('.code-card').forEach((card) => {
    const bar = $('.card-bar', card);
    const code = $('pre code', card);
    if (!bar || !code) return;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-btn';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', 'Copy code');

    button.addEventListener('click', async () => {
      try {
        await copyText(code.textContent);
      } catch {
        if (copyStatus) copyStatus.textContent = 'Copy failed. Select the code and copy it.';
        return;
      }
      flashCopied(button, button, 'Copy');
      button.textContent = 'Copied';
      if (copyStatus) copyStatus.textContent = 'Code copied to the clipboard.';
    });

    bar.appendChild(button);
  });

  /* ---------- reveal on scroll ---------- */

  const revealTargets = $$('[data-reveal]');

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-in');
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.08, rootMargin: '0px 0px -4% 0px' });

    revealTargets.forEach((element) => observer.observe(element));
  } else {
    revealTargets.forEach((element) => element.classList.add('is-in'));
  }

  /* ---------- auto-cycle the compile / gate demo ---------- */

  const gatePanel = document.querySelector('.gate-panel');
  const gateCompile = document.getElementById('gate-bad');
  const gateRun = document.getElementById('gate-good');

  if (gatePanel && gateCompile && gateRun) {
    const AUTO_SWITCH_MS = 5000;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let autoTimer = null;
    let userTookOver = false;
    let panelVisible = false;

    const canAutoSwitch = () => panelVisible && !userTookOver && !document.hidden && !reducedMotion.matches;

    const stopAutoSwitch = () => {
      if (autoTimer === null) return;
      window.clearInterval(autoTimer);
      autoTimer = null;
    };

    const startAutoSwitch = () => {
      if (!canAutoSwitch() || autoTimer !== null) return;
      autoTimer = window.setInterval(() => {
        if (!canAutoSwitch()) {
          stopAutoSwitch();
          return;
        }
        if (gateRun.checked) gateCompile.checked = true;
        else gateRun.checked = true;
      }, AUTO_SWITCH_MS);
    };

    const panelObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        panelVisible = entry.isIntersecting;
        if (panelVisible) startAutoSwitch();
        else stopAutoSwitch();
      });
    }, { threshold: 0.05 });

    panelObserver.observe(gatePanel);

    [gateCompile, gateRun].forEach((input) => {
      input.addEventListener('change', () => {
        userTookOver = true;
        stopAutoSwitch();
      });
      input.addEventListener('focus', () => {
        userTookOver = true;
        stopAutoSwitch();
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopAutoSwitch();
      else startAutoSwitch();
    });

    reducedMotion.addEventListener('change', () => {
      if (reducedMotion.matches) stopAutoSwitch();
      else startAutoSwitch();
    });
  }

  /* ---------- light the four-step flow one by one ---------- */

  const flowSteps = document.querySelector('.gate-flow--four');

  if (flowSteps) {
    const flowCards = [...flowSteps.querySelectorAll('.flow-card')];
    const flowArrows = [...flowSteps.querySelectorAll('.flow-arrow')];
    const flowReduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    const STEP_MS = 1500;
    const LOOP_PAUSE_MS = 900;
    let flowTimer = null;
    let flowVisible = false;
    let flowStep = 0;

    const clearFlowTimer = () => {
      if (flowTimer !== null) {
        window.clearTimeout(flowTimer);
        flowTimer = null;
      }
    };

    const paintFlow = (index) => {
      flowCards.forEach((card, i) => card.classList.toggle('is-active', i === index));
      flowArrows.forEach((arrow, i) => arrow.classList.toggle('is-active', i === index));
    };

    const stopFlow = () => {
      clearFlowTimer();
      paintFlow(-1);
    };

    const tickFlow = () => {
      if (!flowVisible || document.hidden || flowReduced.matches) {
        stopFlow();
        return;
      }

      if (flowStep < flowCards.length) {
        paintFlow(flowStep);
        flowStep += 1;
        flowTimer = window.setTimeout(tickFlow, STEP_MS);
      } else {
        paintFlow(-1);
        flowStep = 0;
        flowTimer = window.setTimeout(tickFlow, LOOP_PAUSE_MS);
      }
    };

    const startFlow = () => {
      if (flowTimer !== null || !flowVisible || flowReduced.matches) return;
      flowStep = 0;
      tickFlow();
    };

    const flowObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        flowVisible = entry.isIntersecting;
        if (flowVisible) startFlow();
        else stopFlow();
      });
    }, { threshold: 0.15 });

    flowObserver.observe(flowSteps);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stopFlow();
      else startFlow();
    });

    flowReduced.addEventListener('change', () => {
      if (flowReduced.matches) stopFlow();
      else startFlow();
    });
  }

  /* ---------- mobile menu ---------- */

  const menuButton = $('#menu-button');
  const mobileMenu = $('#mobile-menu');

  if (menuButton && mobileMenu) {
    const closeMenu = () => {
      mobileMenu.hidden = true;
      menuButton.setAttribute('aria-expanded', 'false');
      menuButton.setAttribute('aria-label', 'Open menu');
    };

    menuButton.addEventListener('click', () => {
      const open = mobileMenu.hidden;
      mobileMenu.hidden = !open;
      menuButton.setAttribute('aria-expanded', String(open));
      menuButton.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
    });

    $$('a', mobileMenu).forEach((link) => link.addEventListener('click', closeMenu));

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !mobileMenu.hidden) {
        closeMenu();
        menuButton.focus();
      }
    });
  }

  /* ---------- inspector stream ---------- */

  const actionList = $('#action-list');
  const streamToggle = $('#stream-toggle');
  const streamStatus = $('#stream-status');
  const filters = $$('.filter');

  if (actionList && streamToggle && streamStatus) {
    const groups = {
      dependency: 'Dependency',
      event: 'Event',
      message: 'Message',
      log: 'Log',
      exception: 'Exception'
    };

    const badgeClass = {
      dependency: 'gray',
      event: 'blue',
      message: 'purple',
      log: 'gray',
      exception: 'amber'
    };

    const pool = [
      ['event', 'raised', 'Order.Paid'],
      ['message', 'sent', 'Billing.Receipt → notification.peer'],
      ['dependency', 'resolved', 'NotificationService'],
      ['log', 'info', 'receipt sent'],
      ['exception', 'reported', 'MAILBOX_FULL / Mailer'],
      ['event', 'raised', 'Invoice.Sent'],
      ['message', 'sent', 'Audit.Append → audit.peer'],
      ['dependency', 'resolved', 'AuditService'],
      ['log', 'debug', 'flush complete'],
      ['event', 'raised', 'Order.Shipped']
    ];

    let live = false;
    let cursor = 0;
    let timer = null;
    let activeFilter = 'all';

    const clock = () => new Date().toLocaleTimeString('en-GB', { hour12: false });

    const makeRow = ([group, verb, detail]) => {
      const row = document.createElement('li');
      row.className = 'action is-new';
      row.dataset.group = group;

      const time = document.createElement('span');
      time.className = 'action__time';
      time.textContent = clock();

      const badge = document.createElement('span');
      badge.className = `badge badge--${badgeClass[group]}`;
      badge.textContent = groups[group];

      const actionVerb = document.createElement('span');
      actionVerb.className = 'action__verb';
      actionVerb.textContent = verb;

      const actionDetail = document.createElement('span');
      actionDetail.className = 'action__detail';
      actionDetail.textContent = detail;

      const instance = document.createElement('span');
      instance.className = 'action__inst';
      instance.textContent = cursor % 3 === 0 ? 'inst_c41b' : 'inst_7f2a';

      row.append(time, badge, actionVerb, actionDetail, instance);
      return row;
    };

    const applyFilter = () => {
      $$('.action', actionList).forEach((row) => {
        const hide = activeFilter !== 'all' && row.dataset.group !== activeFilter;
        row.classList.toggle('is-filtered', hide);
      });
    };

    const appendAction = () => {
      const entry = pool[cursor % pool.length];
      cursor += 1;
      actionList.appendChild(makeRow(entry));
      while (actionList.children.length > 14) {
        actionList.removeChild(actionList.firstElementChild);
      }
      applyFilter();
      actionList.scrollTop = actionList.scrollHeight;
    };

    const start = () => {
      if (live) return;
      live = true;
      streamStatus.textContent = 'Live';
      streamStatus.classList.add('is-live');
      streamToggle.textContent = 'Pause';
      appendAction();
      timer = setInterval(appendAction, 1800);
    };

    const stop = () => {
      if (!live) return;
      live = false;
      clearInterval(timer);
      timer = null;
      streamStatus.textContent = 'Paused';
      streamStatus.classList.remove('is-live');
      streamToggle.textContent = 'Resume';
    };

    streamToggle.addEventListener('click', () => {
      if (live) stop();
      else start();
    });

    filters.forEach((button) => {
      button.addEventListener('click', () => {
        activeFilter = button.dataset.filter || 'all';
        filters.forEach((other) => {
          const active = other === button;
          other.classList.toggle('is-active', active);
          other.setAttribute('aria-pressed', String(active));
        });
        applyFilter();
      });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
    });
  }

  /* ---------- host table labels ---------- */

  const hostTable = document.querySelector('.host-table');
  if (hostTable) {
    const heads = [...hostTable.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    hostTable.querySelectorAll('tbody tr').forEach((row) => {
      row.querySelectorAll('td').forEach((cell, index) => {
        cell.setAttribute('data-label', heads[index + 1] || '');
      });
    });
  }

  /* ---------- active nav section ---------- */

  const navLinks = $$('.nav__links a');
  const sections = navLinks
    .map((link) => $(link.getAttribute('href')))
    .filter(Boolean);

  if ('IntersectionObserver' in window && sections.length) {
    const navObserver = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        navLinks.forEach((link) => {
          link.classList.toggle('is-active', link.getAttribute('href') === `#${entry.target.id}`);
        });
      });
    }, { rootMargin: '-30% 0px -60% 0px', threshold: 0 });

    sections.forEach((section) => navObserver.observe(section));
  }
})();
