(() => {
  'use strict';

  const OPENAPI_URL = '/api/openapi.json';
  const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

  let specDoc = null;
  let bearerToken = '';
  let allOperations = [];

  const apiTitleEl = document.getElementById('api-title');
  const apiVersionEl = document.getElementById('api-version');
  const filterInput = document.getElementById('endpoint-filter');
  const authorizeBtn = document.getElementById('authorize-btn');
  const authorizeBtnLabel = document.getElementById('authorize-btn-label');
  const endpointTotalBadge = document.getElementById('endpoint-total-badge');
  const tagNav = document.getElementById('tag-nav');
  const statusBanner = document.getElementById('status-banner');
  const endpointsRoot = document.getElementById('endpoints-root');

  const authBackdrop = document.getElementById('auth-modal-backdrop');
  const authModalClose = document.getElementById('auth-modal-close');
  const authCancelBtn = document.getElementById('auth-cancel-btn');
  const authClearBtn = document.getElementById('auth-clear-btn');
  const authForm = document.getElementById('auth-form');
  const tokenInput = document.getElementById('bearer-token-input');
  const authStatePill = document.getElementById('auth-state-pill');

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function svgIcon(paths, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 16));
    svg.setAttribute('height', String(size || 16));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const child = document.createElementNS(ns, def.tag);
      for (const [k, v] of Object.entries(def.attrs)) {
        child.setAttribute(k, v);
      }
      svg.appendChild(child);
    }
    return svg;
  }

  function resolveRef(schema, seen) {
    if (!schema || typeof schema !== 'object') return schema;
    if (typeof schema.$ref === 'string') {
      const ref = schema.$ref;
      const visited = seen || new Set();
      if (visited.has(ref)) return {};
      const nextSeen = new Set(visited);
      nextSeen.add(ref);
      const prefix = '#/components/schemas/';
      if (ref.startsWith(prefix) && specDoc && specDoc.components && specDoc.components.schemas) {
        const target = specDoc.components.schemas[ref.slice(prefix.length)];
        return target ? resolveRef(target, nextSeen) : {};
      }
      return {};
    }
    return schema;
  }

  function sampleFromSchema(rawSchema, depth, seen) {
    if (depth > 4) return {};
    const schema = resolveRef(rawSchema, seen);
    if (!schema || typeof schema !== 'object') return null;

    if (schema.default !== undefined) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
      return sampleFromSchema(schema.oneOf[0], depth + 1, seen);
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
      return sampleFromSchema(schema.anyOf[0], depth + 1, seen);
    }

    const rawType = Array.isArray(schema.type)
      ? schema.type.find((t) => t !== 'null') || schema.type[0]
      : schema.type;

    if (rawType === 'object' || schema.properties) {
      const out = {};
      const props = schema.properties || {};
      const required = Array.isArray(schema.required) ? new Set(schema.required) : null;
      const keys = Object.keys(props);
      const chosen = required && required.size > 0
        ? keys.filter((k) => required.has(k)).slice(0, 8)
        : keys.slice(0, 6);
      for (const key of chosen) {
        out[key] = sampleFromSchema(props[key], depth + 1, seen);
      }
      return out;
    }
    if (rawType === 'array') {
      return schema.items ? [sampleFromSchema(schema.items, depth + 1, seen)] : [];
    }
    if (rawType === 'integer') return 0;
    if (rawType === 'number') return 0;
    if (rawType === 'boolean') return false;
    if (rawType === 'string') {
      if (schema.format === 'uuid') return '00000000-0000-0000-0000-000000000000';
      if (schema.format === 'date-time') return new Date().toISOString();
      return '';
    }
    return {};
  }

  function formatSchemaType(rawSchema) {
    const schema = resolveRef(rawSchema);
    if (!schema || typeof schema !== 'object') return 'string';
    if (Array.isArray(schema.type)) {
      return schema.type.join(' | ');
    }
    if (schema.type === 'array' && schema.items) {
      return `${formatSchemaType(schema.items)}[]`;
    }
    return schema.format ? `${schema.type || 'string'} (${schema.format})` : (schema.type || 'any');
  }

  function updateAuthUi() {
    const isAuthed = bearerToken.length > 0;
    authorizeBtn.classList.toggle('authorized', isAuthed);
    authorizeBtnLabel.textContent = isAuthed ? 'Authorized' : 'Authorize';
    authClearBtn.classList.toggle('hidden', !isAuthed);
    if (isAuthed) {
      const prefix = bearerToken.slice(0, 12);
      authStatePill.textContent = `Active bearerAuth token (${prefix}…)`;
      authStatePill.classList.remove('hidden');
    } else {
      authStatePill.classList.add('hidden');
      authStatePill.textContent = '';
    }
  }

  function openAuthModal() {
    tokenInput.value = bearerToken;
    updateAuthUi();
    authBackdrop.classList.remove('hidden');
    tokenInput.focus();
  }

  function closeAuthModal() {
    authBackdrop.classList.add('hidden');
    authorizeBtn.focus();
  }

  function buildRequestUrl(pathTemplate, paramInputs) {
    let resolvedPath = pathTemplate;
    const query = new URLSearchParams();
    for (const item of paramInputs) {
      const val = item.input.value.trim();
      if (item.param.in === 'path') {
        resolvedPath = resolvedPath.replace(
          `{${item.param.name}}`,
          val ? encodeURIComponent(val) : `{${item.param.name}}`
        );
      } else if (item.param.in === 'query' && val !== '') {
        query.append(item.param.name, val);
      }
    }
    const qs = query.toString();
    return qs ? `${resolvedPath}?${qs}` : resolvedPath;
  }

  function buildEndpointCard(opInfo) {
    const card = el('div', 'endpoint-card');
    card.dataset.endpoint = opInfo.path;
    card.dataset.method = opInfo.method;
    card.dataset.searchText = [
      opInfo.method,
      opInfo.path,
      opInfo.summary,
      opInfo.tag,
      opInfo.operationId,
    ]
      .join(' ')
      .toLowerCase();

    const toggleBtn = el('button', 'endpoint-toggle');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-expanded', 'false');

    const leftRow = el('div', 'endpoint-summary-row');
    leftRow.appendChild(
      el('span', `method-badge method-${opInfo.method}`, opInfo.method.toUpperCase())
    );
    leftRow.appendChild(el('span', 'endpoint-path', opInfo.path));
    if (opInfo.summary) {
      leftRow.appendChild(el('span', 'endpoint-summary', opInfo.summary));
    }

    const rightRow = el('div', 'endpoint-meta-right');
    if (opInfo.secured) {
      const lockBadge = el('span', 'lock-badge');
      lockBadge.title = 'Requires bearerAuth (ML-DSA-65)';
      lockBadge.appendChild(
        svgIcon(
          [
            { tag: 'rect', attrs: { width: '18', height: '11', x: '3', y: '11', rx: '2', ry: '2' } },
            { tag: 'path', attrs: { d: 'M7 11V7a5 5 0 0 1 10 0v4' } },
          ],
          14
        )
      );
      rightRow.appendChild(lockBadge);
    }
    const chevron = svgIcon([{ tag: 'path', attrs: { d: 'm6 9 6 6 6-6' } }], 16);
    chevron.classList.add('chevron');
    rightRow.appendChild(chevron);

    toggleBtn.appendChild(leftRow);
    toggleBtn.appendChild(rightRow);

    const body = el('div', 'endpoint-body hidden');
    let bodyRendered = false;

    function ensureBodyRendered() {
      if (bodyRendered) return;
      bodyRendered = true;

      if (opInfo.description && opInfo.description !== opInfo.summary) {
        body.appendChild(el('p', 'endpoint-description', opInfo.description));
      }

      const paramInputs = [];
      const params = Array.isArray(opInfo.operation.parameters) ? opInfo.operation.parameters : [];
      if (params.length > 0) {
        const paramSection = el('div');
        const headingRow = el('div', 'section-heading-row');
        headingRow.appendChild(el('h3', '', 'Parameters'));
        const locations = Array.from(new Set(params.map((p) => p.in))).join(', ');
        headingRow.appendChild(el('span', 'section-caption', locations));
        paramSection.appendChild(headingRow);

        const tableWrap = el('div', 'params-table-wrap');
        const table = el('table', 'params-table');
        const thead = el('thead');
        const headRow = el('tr');
        for (const label of ['Name', 'In', 'Type', 'Description', 'Value']) {
          headRow.appendChild(el('th', '', label));
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = el('tbody');
        for (const param of params) {
          const tr = el('tr');
          const nameCell = el('td', 'param-name', param.name);
          if (param.required) {
            nameCell.appendChild(el('span', 'required-star', '*'));
          }
          tr.appendChild(nameCell);
          tr.appendChild(el('td', 'param-type', param.in || 'query'));
          tr.appendChild(el('td', 'param-type', formatSchemaType(param.schema)));
          tr.appendChild(el('td', 'param-desc', param.description || ''));

          const valCell = el('td');
          const resolvedSchema = resolveRef(param.schema);
          let inputEl;
          if (resolvedSchema && Array.isArray(resolvedSchema.enum) && resolvedSchema.enum.length > 0) {
            inputEl = el('select', 'param-input');
            if (!param.required) {
              const emptyOpt = el('option', '', '(any)');
              emptyOpt.value = '';
              inputEl.appendChild(emptyOpt);
            }
            for (const enumVal of resolvedSchema.enum) {
              const opt = el('option', '', String(enumVal));
              opt.value = String(enumVal);
              inputEl.appendChild(opt);
            }
          } else {
            inputEl = el('input', 'param-input');
            inputEl.type =
              resolvedSchema && (resolvedSchema.type === 'integer' || resolvedSchema.type === 'number')
                ? 'number'
                : 'text';
            inputEl.placeholder = param.required ? 'required' : 'optional';
            if (resolvedSchema && resolvedSchema.default !== undefined) {
              inputEl.value = String(resolvedSchema.default);
            }
          }
          inputEl.setAttribute('aria-label', `${param.name} (${param.in})`);
          valCell.appendChild(inputEl);
          tr.appendChild(valCell);
          tbody.appendChild(tr);
          paramInputs.push({ param, input: inputEl });
        }
        table.appendChild(tbody);
        tableWrap.appendChild(table);
        paramSection.appendChild(tableWrap);
        body.appendChild(paramSection);
      }

      let bodyTextarea = null;
      const reqBody = opInfo.operation.requestBody;
      const jsonMedia = reqBody && reqBody.content && reqBody.content['application/json'];
      if (jsonMedia) {
        const reqSection = el('div');
        const headingRow = el('div', 'section-heading-row');
        headingRow.appendChild(el('h3', '', 'Request Body'));
        headingRow.appendChild(el('span', 'section-caption', 'application/json'));
        reqSection.appendChild(headingRow);

        bodyTextarea = el('textarea', 'body-textarea');
        bodyTextarea.spellcheck = false;
        bodyTextarea.setAttribute('aria-label', 'JSON request body');
        const sample = sampleFromSchema(jsonMedia.schema, 0);
        bodyTextarea.value = JSON.stringify(sample, null, 2);
        reqSection.appendChild(bodyTextarea);
        body.appendChild(reqSection);
      }

      const executeRow = el('div', 'execute-row');
      const executeBtn = el('button', 'btn-primary');
      executeBtn.type = 'button';
      executeBtn.appendChild(
        svgIcon([{ tag: 'polygon', attrs: { points: '6 3 20 12 6 21 6 3' } }], 14)
      );
      executeBtn.appendChild(el('span', '', 'Execute'));

      const urlPreview = el(
        'span',
        'resolved-url',
        `${opInfo.method.toUpperCase()} ${buildRequestUrl(opInfo.path, paramInputs)}`
      );
      for (const item of paramInputs) {
        item.input.addEventListener('input', () => {
          urlPreview.textContent = `${opInfo.method.toUpperCase()} ${buildRequestUrl(
            opInfo.path,
            paramInputs
          )}`;
        });
      }

      executeRow.appendChild(executeBtn);
      executeRow.appendChild(urlPreview);
      body.appendChild(executeRow);

      const responseBox = el('div', 'response-box hidden');
      const responseMeta = el('div', 'response-meta');
      const responseMetaLeft = el('div', 'response-meta-left');
      const statusBadge = el('span', 'status-badge');
      const contentTypeSpan = el('span', 'section-caption');
      responseMetaLeft.appendChild(statusBadge);
      responseMetaLeft.appendChild(contentTypeSpan);
      const timingSpan = el('span', 'resolved-url');
      responseMeta.appendChild(responseMetaLeft);
      responseMeta.appendChild(timingSpan);

      const responsePre = el('pre', 'response-pre');
      const responseCode = el('code');
      responsePre.appendChild(responseCode);
      responseBox.appendChild(responseMeta);
      responseBox.appendChild(responsePre);
      body.appendChild(responseBox);

      const docResponses = opInfo.operation.responses;
      if (docResponses && typeof docResponses === 'object') {
        const respRow = el('div', 'documented-responses');
        for (const [code, respDef] of Object.entries(docResponses)) {
          const chip = el('span', 'doc-resp-chip');
          chip.appendChild(el('span', 'doc-resp-code', code));
          if (respDef && respDef.description) {
            chip.appendChild(el('span', '', respDef.description));
          }
          respRow.appendChild(chip);
        }
        body.appendChild(respRow);
      }

      executeBtn.addEventListener('click', async () => {
        const missingPath = paramInputs.find(
          (item) => item.param.in === 'path' && item.input.value.trim() === ''
        );
        if (missingPath) {
          responseBox.classList.remove('hidden');
          statusBadge.className = 'status-badge status-warn';
          statusBadge.textContent = 'Missing parameter';
          contentTypeSpan.textContent = '';
          timingSpan.textContent = '';
          responseCode.textContent = `Path parameter "${missingPath.param.name}" is required.`;
          missingPath.input.focus();
          return;
        }

        const url = buildRequestUrl(opInfo.path, paramInputs);
        const headers = { Accept: 'application/json, text/plain, */*' };
        if (bearerToken) {
          headers.Authorization = `Bearer ${bearerToken}`;
        }

        const init = {
          method: opInfo.method.toUpperCase(),
          headers,
        };

        if (bodyTextarea && opInfo.method !== 'get') {
          headers['Content-Type'] = 'application/json';
          init.body = bodyTextarea.value;
        }

        executeBtn.disabled = true;
        const startedAt = performance.now();
        try {
          const res = await fetch(url, init);
          const elapsedMs = Math.round(performance.now() - startedAt);
          const contentType = res.headers.get('content-type') || '';
          const rawText = await res.text();
          let displayBody = rawText;
          if (contentType.includes('application/json') && rawText.trim().length > 0) {
            try {
              displayBody = JSON.stringify(JSON.parse(rawText), null, 2);
            } catch {
              displayBody = rawText;
            }
          }

          responseBox.classList.remove('hidden');
          const statusClass =
            res.status >= 200 && res.status < 300
              ? 'status-ok'
              : res.status >= 400 && res.status < 500
              ? 'status-warn'
              : 'status-err';
          statusBadge.className = `status-badge ${statusClass}`;
          statusBadge.textContent = `${res.status} ${res.statusText || ''}`.trim();
          contentTypeSpan.textContent = contentType.split(';')[0] || 'empty';
          timingSpan.textContent = `${elapsedMs}ms`;
          responseCode.textContent = displayBody || '(empty response body)';
        } catch (err) {
          responseBox.classList.remove('hidden');
          statusBadge.className = 'status-badge status-err';
          statusBadge.textContent = 'Network Error';
          contentTypeSpan.textContent = '';
          timingSpan.textContent = '';
          responseCode.textContent = String(err);
        } finally {
          executeBtn.disabled = false;
        }
      });
    }

    toggleBtn.addEventListener('click', () => {
      const nextExpanded = toggleBtn.getAttribute('aria-expanded') !== 'true';
      if (nextExpanded) {
        ensureBodyRendered();
      }
      toggleBtn.setAttribute('aria-expanded', String(nextExpanded));
      body.classList.toggle('hidden', !nextExpanded);
    });

    card.appendChild(toggleBtn);
    card.appendChild(body);
    return card;
  }

  function renderSpec(spec) {
    specDoc = spec;
    if (spec.info && spec.info.title) {
      apiTitleEl.textContent = spec.info.title;
    }
    if (spec.openapi) {
      apiVersionEl.textContent = `OpenAPI ${spec.openapi}`;
    }

    const grouped = new Map();
    const paths = spec.paths || {};
    allOperations = [];

    for (const [path, pathItem] of Object.entries(paths)) {
      if (!pathItem || typeof pathItem !== 'object') continue;
      for (const method of HTTP_METHODS) {
        const operation = pathItem[method];
        if (!operation || typeof operation !== 'object') continue;
        const tag =
          Array.isArray(operation.tags) && operation.tags.length > 0
            ? operation.tags[0]
            : 'default';
        const opInfo = {
          tag,
          path,
          method,
          operation,
          operationId: operation.operationId || '',
          summary: operation.summary || '',
          description: operation.description || '',
          secured: Array.isArray(operation.security) && operation.security.length > 0,
        };
        allOperations.push(opInfo);
        if (!grouped.has(tag)) grouped.set(tag, []);
        grouped.get(tag).push(opInfo);
      }
    }

    const total = allOperations.length;
    endpointTotalBadge.textContent = String(total);
    filterInput.placeholder = `Filter ${total} endpoints...`;
    statusBanner.classList.add('hidden');

    tagNav.textContent = '';
    endpointsRoot.textContent = '';

    const sortedTags = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b));
    for (const tag of sortedTags) {
      const ops = grouped.get(tag);
      const sectionId = `tag-${tag.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

      const navLink = el('a', 'tag-nav-link');
      navLink.href = `#${sectionId}`;
      navLink.appendChild(el('span', '', tag));
      navLink.appendChild(el('span', 'tag-nav-count', String(ops.length)));
      tagNav.appendChild(navLink);

      const section = el('section', 'tag-section');
      section.id = sectionId;
      section.dataset.tag = tag;

      const header = el('div', 'tag-section-header');
      header.appendChild(el('h2', '', tag));
      header.appendChild(
        el('span', 'tag-count-label', `${ops.length} ${ops.length === 1 ? 'endpoint' : 'endpoints'}`)
      );
      section.appendChild(header);

      for (const opInfo of ops) {
        section.appendChild(buildEndpointCard(opInfo));
      }
      endpointsRoot.appendChild(section);
    }

    const emptyNotice = el('div', 'empty-state hidden', 'No endpoints match your filter.');
    emptyNotice.id = 'filter-empty-state';
    endpointsRoot.appendChild(emptyNotice);
  }

  function applyFilter() {
    const query = filterInput.value.trim().toLowerCase();
    let visibleCount = 0;
    const sections = endpointsRoot.querySelectorAll('.tag-section');
    for (const section of sections) {
      let sectionVisible = 0;
      const cards = section.querySelectorAll('.endpoint-card');
      for (const card of cards) {
        const matches = !query || (card.dataset.searchText || '').includes(query);
        card.classList.toggle('hidden', !matches);
        if (matches) {
          sectionVisible += 1;
          visibleCount += 1;
        }
      }
      section.classList.toggle('hidden', sectionVisible === 0);
    }
    const emptyNotice = document.getElementById('filter-empty-state');
    if (emptyNotice) {
      emptyNotice.classList.toggle('hidden', visibleCount > 0);
    }
  }

  filterInput.addEventListener('input', applyFilter);
  authorizeBtn.addEventListener('click', openAuthModal);
  authModalClose.addEventListener('click', closeAuthModal);
  authCancelBtn.addEventListener('click', closeAuthModal);
  authBackdrop.addEventListener('click', (event) => {
    if (event.target === authBackdrop) closeAuthModal();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !authBackdrop.classList.contains('hidden')) {
      closeAuthModal();
    }
  });

  authForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const raw = tokenInput.value.trim();
    bearerToken = raw.replace(/^Bearer\s+/i, '');
    updateAuthUi();
    closeAuthModal();
  });

  authClearBtn.addEventListener('click', () => {
    bearerToken = '';
    tokenInput.value = '';
    updateAuthUi();
  });

  fetch(OPENAPI_URL, { headers: { Accept: 'application/json' } })
    .then((res) => {
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} loading ${OPENAPI_URL}`);
      }
      return res.json();
    })
    .then((spec) => {
      renderSpec(spec);
    })
    .catch((err) => {
      statusBanner.classList.add('error');
      statusBanner.textContent = `Failed to load OpenAPI specification: ${String(err)}`;
    });
})();
