(function () {
  "use strict";

  const MAX_TEMPLATE_BYTES = 4 * 1024 * 1024;
  const PDFJS_MODULE = "assets/vendor/pdfjs/pdf.mjs";
  const PDFJS_WORKER = "assets/vendor/pdfjs/pdf.worker.mjs";

  let api = null;
  let initialized = false;
  let pdfjsPromise = null;
  let previewDocument = null;
  let draft = null;
  let currentPageIndex = 0;
  let selectedFieldId = "";
  const selectedFieldIds = new Set();
  let fieldClipboard = [];
  let dirty = false;
  let renderSequence = 0;
  let renderTask = null;
  let zoomTimer = 0;
  let previewScale = 1.15;
  let previewPageSize = null;
  let previewMetricsDocument = null;
  const previewMetricsFonts = new Map();
  const previewFontLoads = new Map();
  const fontBytesCache = new Map();
  const fontMetrics = new WeakMap();
  const previewUpdates = new WeakMap();
  let outputPreview = null;
  let exportSequence = 0;
  let deleteArmedUntil = 0;

  const $ = function (id) {
    return document.getElementById(id);
  };

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function uid(prefix) {
    return prefix + "-" + Math.random().toString(36).slice(2, 10).toUpperCase();
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
  }

  function activeReference() {
    return api && api.activeTableReference ? api.activeTableReference() : null;
  }

  function templates() {
    const active = activeReference();
    const state = api.getState();
    if (!active) return [];
    return (state.pdfTemplates || []).filter(function (template) {
      return template.tableId === active.table.id;
    });
  }

  function selectedField() {
    return draft && (draft.fields || []).find(function (field) {
      return field.id === selectedFieldId;
    });
  }

  function pageFields() {
    return draft ? (draft.fields || []).filter((field) => Number(field.pageIndex || 0) === currentPageIndex) : [];
  }

  function selectedFields() {
    return pageFields().filter((field) => selectedFieldIds.has(field.id));
  }

  function selectFields(ids) {
    selectedFieldIds.clear();
    ids.forEach((id) => selectedFieldIds.add(id));
    selectedFieldId = ids[ids.length - 1] || "";
  }

  function fieldBounds(fields) {
    return {
      left: Math.min(...fields.map((f) => f.x)),
      top: Math.min(...fields.map((f) => f.y)),
      right: Math.max(...fields.map((f) => f.x + f.width)),
      bottom: Math.max(...fields.map((f) => f.y + f.height))
    };
  }

  function copyFields() {
    const fields = selectedFields();
    if (!fields.length) return;
    fieldClipboard = clone(fields);
    syncFieldControls();
  }

  function duplicateFields(fields, pageIndex) {
    if (!fields.length) return [];
    const bounds = fieldBounds(fields);
    const offsetX = Math.min(0.012, Math.max(0, 1 - bounds.right));
    const offsetY = Math.min(0.018, Math.max(0, 1 - bounds.bottom));
    return fields.map((field) => Object.assign(clone(field), {
      id: uid("pdf-field"), pageIndex,
      x: field.x + offsetX, y: field.y + offsetY
    }));
  }

  function pasteFields() {
    if (!draft || !fieldClipboard.length) return;
    const copies = duplicateFields(fieldClipboard, currentPageIndex);
    draft.fields.push(...copies);
    selectFields(copies.map((field) => field.id));
    markDirty();
    renderFields();
  }

  function applyGroupRecord() {
    const input = $("pdf-group-record");
    if (!input.value || !input.checkValidity()) return;
    const number = recordNumber({ recordNumber: input.value });
    selectedFields().forEach((field) => { field.recordNumber = number; });
    markDirty();
    renderFields();
  }

  function bytesToBase64(bytes) {
    let result = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      result += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize));
    }
    return window.btoa(result);
  }

  function base64ToBytes(value) {
    const binary = window.atob(value || "");
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  async function loadPdfJs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(new URL(PDFJS_MODULE, document.baseURI).href).then(function (pdfjs) {
        pdfjs.GlobalWorkerOptions.workerSrc = new URL(PDFJS_WORKER, document.baseURI).href;
        return pdfjs;
      });
    }
    return pdfjsPromise;
  }

  function markDirty() {
    dirty = true;
    $("pdf-template-status").textContent = "Kaydedilmemiş değişiklikler var";
  }

  function markSaved() {
    dirty = false;
    $("pdf-template-status").textContent = "Şablon güncel";
  }

  // Yönetici modu açıksa işlemi hemen, kapalıysa parola doğrulandıktan sonra
  // çalıştırır. Böylece her yönetici işlemi iki durumu ayrıca düşünmek zorunda kalmaz.
  function runAsAdministrator(action) {
    if (api.requireAdministrator(action)) action();
  }

  function resetDeleteButton() {
    deleteArmedUntil = 0;
    const button = $("pdf-template-delete");
    button.textContent = "Sil";
    button.disabled = !draft;
  }

  function sourceOptions() {
    const active = activeReference();
    const columns = active ? api.getColumns(active.table) : [];
    return [
      { value: "", label: "Bir sütun seçin" },
      { value: "today", label: "Bugünün tarihi" },
      { value: "operator", label: "Kullanıcı adı" },
      { value: "static", label: "Sabit metin" }
    ].concat(columns.map(function (column) {
      return { value: "column:" + column.key, label: column.label };
    }));
  }

  function fieldSourceValue(field) {
    if (!field) return "";
    if (field.sourceType === "column") return "column:" + (field.columnKey || "");
    return field.sourceType || "";
  }

  function recordNumber(field) {
    return clamp(Math.trunc(Number(field.recordNumber) || 1), 1, 100);
  }

  // Aynı sıra numarasındaki alanlar aynı kaydı kullanır; eski şablonlar 1'dir.
  function recordSlots(template) {
    const numbers = (template.fields || []).map(recordNumber);
    return [...new Set(numbers.length ? numbers : [1])].sort((a, b) => a - b);
  }

  function fieldLabel(field) {
    return "[" + recordNumber(field || {}) + "] " + sourceLabel(field);
  }

  function sourceLabel(field) {
    if (!field) return "Alan";
    if (field.kind === "checkbox") {
      const option = sourceOptions().find(function (entry) {
        return entry.value === fieldSourceValue(field);
      });
      return "☐ " + (option ? option.label : "Onay kutusu");
    }
    const value = fieldSourceValue(field);
    const option = sourceOptions().find(function (entry) { return entry.value === value; });
    if (value === "static") return field.staticText || "Sabit metin";
    return option ? option.label : "Bir sütun seçin";
  }

  function renderTemplateList() {
    const rows = templates();
    $("pdf-template-list").innerHTML = rows.length ? rows.map(function (template) {
      return '<button class="pdf-template-list-item' +
        (draft && draft.id === template.id ? " is-active" : "") +
        '" type="button" data-pdf-template-id="' + escapeHtml(template.id) + '">' +
        "<strong>" + escapeHtml(template.name) + "</strong>" +
        "<small>" + escapeHtml(String(template.pageCount || 1)) + " sayfa · " +
        escapeHtml(String((template.fields || []).length)) + " alan</small></button>";
    }).join("") : '<div class="muted">Bu liste için kayıtlı PDF şablonu yok.</div>';
  }

  function renderSourceSelect() {
    const select = $("pdf-field-source");
    select.innerHTML = sourceOptions().map(function (option) {
      return '<option value="' + escapeHtml(option.value) + '">' +
        escapeHtml(option.label) + "</option>";
    }).join("");
  }

  function syncFieldControls() {
    const field = selectedField();
    const controls = $("pdf-field-controls");
    const group = selectedFields();
    $("pdf-template-fields").classList.toggle("has-group-selection", group.length > 1);
    controls.hidden = !field || group.length > 1;
    $("pdf-group-controls").hidden = group.length < 2;
    $("pdf-copy-fields").disabled = !group.length;
    $("pdf-paste-fields").disabled = !draft || !fieldClipboard.length;
    if (group.length > 1) {
      $("pdf-field-help").textContent = group.length + " alan seçili";
      const first = recordNumber(group[0]);
      $("pdf-group-record").value = group.every((entry) => recordNumber(entry) === first) ? first : "";
      return;
    }
    $("pdf-field-help").textContent = field
      ? "Alanı sürükleyebilir, sağ alt köşesinden boyutlandırabilirsiniz."
      : "Düzenlemek için sayfa üzerindeki bir alanı seçin.";
    if (!field) return;

    const checkbox = field.kind === "checkbox";
    $("pdf-field-kind").value = checkbox ? "checkbox" : "text";
    $("pdf-field-record").value = recordNumber(field);
    $("pdf-field-source").value = fieldSourceValue(field);
    $("pdf-field-static-row").hidden = field.sourceType !== "static";
    $("pdf-field-static").value = field.staticText || "";
    $("pdf-field-match-row").hidden = !checkbox || field.sourceType !== "column";
    $("pdf-field-match").value = field.matchValue || "";
    $("pdf-text-properties").hidden = checkbox;
    $("pdf-field-bold-row").hidden = checkbox;
    $("pdf-field-overflow-row").hidden = checkbox;
    $("pdf-field-font").value = field.fontFamily || "Arial";
    $("pdf-field-size").value = field.fontSize || 10;
    $("pdf-field-align").value = field.align || "left";
    $("pdf-field-valign").value = field.verticalAlign || "top";
    $("pdf-field-bold").checked = Boolean(field.bold);
    $("pdf-field-overflow").value = overflowMode(field);
    $("pdf-field-color").value = field.color || "#111827";
  }

  function renderFields() {
    const layer = $("pdf-template-fields");
    if (!draft) {
      layer.innerHTML = "";
      syncFieldControls();
      return;
    }
    layer.innerHTML = (draft.fields || []).filter(function (field) {
      return Number(field.pageIndex || 0) === currentPageIndex;
    }).map(function (field) {
      return '<div class="pdf-field-box' + (selectedFieldIds.has(field.id) ? " is-selected" : "") +
        '" title="' + escapeHtml(fieldLabel(field)) + '" data-pdf-field-id="' + escapeHtml(field.id) + '" style="left:' +
        (field.x * 100) + "%;top:" + (field.y * 100) + "%;width:" +
        (field.width * 100) + "%;height:" + (field.height * 100) + '%">' +
        (field.kind === "checkbox"
          ? '<span class="pdf-field-check-preview" title="' + escapeHtml(fieldLabel(field)) + '">☐</span>'
          : '<svg class="pdf-field-text-preview" aria-hidden="true"></svg>') +
        '<i class="pdf-field-resize" data-pdf-resize></i></div>';
    }).join("");
    const fields = new Map(pageFields().map((field) => [field.id, field]));
    layer.querySelectorAll("[data-pdf-field-id]").forEach((box) => {
      updateFieldPreview(box, fields.get(box.dataset.pdfFieldId));
    });
    syncFieldControls();
  }

  // PDF noktalarını ekrandaki piksele çevir; cihazın piksel oranı yalnız PDF
  // canvas çözünürlüğünü etkiler, kutu içindeki yazının boyutunu etkilemez.
  async function updateFieldPreview(box, field) {
    if (!box || !field || field.kind === "checkbox") return;
    const label = box.querySelector(".pdf-field-text-preview");
    if (!label || !previewPageSize) return;
    const sequence = (previewUpdates.get(box) || 0) + 1;
    previewUpdates.set(box, sequence);
    const family = fontFiles[field.fontFamily] || fontFiles.Arial;
    const weight = field.bold ? "700" : "400";
    try {
      if (!previewMetricsDocument) previewMetricsDocument = window.PDFLib.PDFDocument.create();
      const fontKey = weight + " 10px " + family;
      if (document.fonts && !previewFontLoads.has(fontKey)) {
        previewFontLoads.set(fontKey, document.fonts.load(fontKey));
      }
      const [font] = await Promise.all([
        fieldFont(await previewMetricsDocument, previewMetricsFonts, field),
        previewFontLoads.get(fontKey)
      ]);
      if (!box.isConnected || previewUpdates.get(box) !== sequence) return;
      const width = field.width * previewPageSize.width;
      const height = field.height * previewPageSize.height;
      if (!(width > 0 && height > 0)) return;
      const active = activeReference();
      const slot = recordSlots(draft).indexOf(recordNumber(field));
      const sampleItems = $("pdf-template-sample").checked ? exportItems() : [];
      const item = sampleItems[slot];
      const value = sampleItems.length && active
        ? (item ? String(fieldValue(field, item, active.table) ?? "") : "") : sourceLabel(field);
      const layout = positionedText(field, value.normalize("NFC"), width, height, font);
      label.setAttribute("viewBox", "0 0 " + width + " " + height);
      label.setAttribute("preserveAspectRatio", "none");
      label.replaceChildren();
      for (const line of layout.lines) {
        const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
        text.setAttribute("x", line.x);
        text.setAttribute("y", line.y);
        text.setAttribute("font-size", layout.size);
        text.setAttribute("font-family", family);
        text.setAttribute("font-weight", weight);
        text.setAttribute("fill", hexColor(field.color));
        text.setAttribute("xml:space", "preserve");
        text.textContent = line.text;
        label.appendChild(text);
      }
    } catch (_) {
      // Font yüklenemezse yanlış hizalanmış bir önizleme göstermeyiz.
      if (previewUpdates.get(box) === sequence) label.replaceChildren();
    }
  }

  async function renderPage() {
    const sequence = ++renderSequence;
    if (renderTask) {
      const previous = renderTask;
      previous.cancel();
      try { await previous.promise; } catch (_) { /* Önceki çizim iptal edildi. */ }
      if (sequence !== renderSequence) return;
    }
    const stage = $("pdf-template-stage");
    const empty = $("pdf-template-empty");
    if (!previewDocument || !draft) {
      stage.hidden = true;
      empty.hidden = false;
      $("pdf-template-page-label").textContent = "Sayfa 0 / 0";
      renderFields();
      return;
    }

    const pageCount = previewDocument.numPages;
    currentPageIndex = clamp(currentPageIndex, 0, pageCount - 1);
    const page = await previewDocument.getPage(currentPageIndex + 1);
    if (sequence !== renderSequence) return;
    const zoom = Number($("pdf-template-zoom").value || 100) / 100;
    const viewport = page.getViewport({ scale: 1.15 * zoom });
    // Büyük yakınlaştırmalarda devasa canvas ayırıp tarayıcıyı kilitleme.
    const pixelRatio = Math.min(2, window.devicePixelRatio || 1,
      Math.sqrt(16000000 / (viewport.width * viewport.height)),
      8192 / Math.max(viewport.width, viewport.height));
    const renderViewport = page.getViewport({ scale: 1.15 * zoom * pixelRatio });
    const canvas = $("pdf-template-canvas");
    canvas.width = Math.ceil(renderViewport.width);
    canvas.height = Math.ceil(renderViewport.height);
    canvas.style.width = Math.ceil(viewport.width) + "px";
    canvas.style.height = Math.ceil(viewport.height) + "px";
    stage.style.width = Math.ceil(viewport.width) + "px";
    stage.style.height = Math.ceil(viewport.height) + "px";
    previewScale = viewport.scale;
    previewPageSize = { width: viewport.width / previewScale, height: viewport.height / previewScale };
    renderTask = page.render({
      canvasContext: canvas.getContext("2d"),
      viewport: renderViewport
    });
    const task = renderTask;
    try { await task.promise; }
    catch (error) {
      if (sequence !== renderSequence || error.name === "RenderingCancelledException") return;
      api.showToast("PDF önizlemesi oluşturulamadı.", true);
      return;
    } finally {
      if (renderTask === task) renderTask = null;
    }
    if (sequence !== renderSequence) return;

    stage.hidden = false;
    empty.hidden = true;
    $("pdf-template-page-label").textContent = "Sayfa " +
      (currentPageIndex + 1) + " / " + pageCount;
    renderFields();
  }

  function setZoom(value, event) {
    const slider = $("pdf-template-zoom");
    const scroll = $("pdf-template-stage-scroll");
    const stage = $("pdf-template-stage");
    const rect = stage.getBoundingClientRect();
    const bounds = scroll.getBoundingClientRect();
    const x = event ? event.clientX : bounds.left + bounds.width / 2;
    const y = event ? event.clientY : bounds.top + bounds.height / 2;
    const relativeX = rect.width ? (x - rect.left) / rect.width : 0;
    const relativeY = rect.height ? (y - rect.top) / rect.height : 0;
    slider.value = clamp(Number(value), Number(slider.min), Number(slider.max));
    $("pdf-template-zoom-value").textContent = slider.value + "%";
    window.clearTimeout(zoomTimer);
    zoomTimer = window.setTimeout(async function () {
      const sequence = renderSequence + 1;
      await renderPage();
      if (stage.hidden || sequence !== renderSequence) return;
      const next = stage.getBoundingClientRect();
      scroll.scrollLeft += next.left + relativeX * next.width - x;
      scroll.scrollTop += next.top + relativeY * next.height - y;
    }, 90);
  }

  async function openDraft(template) {
    draft = clone(template);
    draft.fields = Array.isArray(draft.fields) ? draft.fields : [];
    selectFields([]);
    currentPageIndex = 0;
    $("pdf-template-name").value = draft.name || "";
    $("pdf-template-status").textContent = "PDF hazırlanıyor…";
    resetDeleteButton();
    renderTemplateList();
    const pdfjs = await loadPdfJs();
    previewDocument = await pdfjs.getDocument({
      data: base64ToBytes(draft.pdfData).slice(),
      disableWasm: true
    }).promise;
    draft.pageCount = previewDocument.numPages;
    markSaved();
    await renderPage();
  }

  function clearDraft() {
    previewDocument = null;
    draft = null;
    selectFields([]);
    currentPageIndex = 0;
    $("pdf-template-name").value = "";
    $("pdf-template-status").textContent = "Değişiklik yok";
    resetDeleteButton();
    renderTemplateList();
    renderPage();
  }

  async function uploadTemplate(file) {
    if (!file) return;
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
      api.showToast("Yalnız PDF şablonu yükleyebilirsiniz.", true);
      return;
    }
    if (file.size > MAX_TEMPLATE_BYTES) {
      api.showToast("PDF şablonu en fazla 4 MB olabilir.", true);
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const pdfjs = await loadPdfJs();
      const documentReference = await pdfjs.getDocument({
        data: bytes.slice(),
        disableWasm: true
      }).promise;
      const active = activeReference();
      draft = {
        id: uid("pdf-template"),
        tableId: active.table.id,
        name: file.name.replace(/\.pdf$/i, "") || "PDF Şablonu",
        fileName: file.name,
        pdfData: bytesToBase64(bytes),
        pageCount: documentReference.numPages,
        fields: [],
        updatedAt: new Date().toISOString()
      };
      previewDocument = documentReference;
      selectFields([]);
      currentPageIndex = 0;
      $("pdf-template-name").value = draft.name;
      renderTemplateList();
      resetDeleteButton();
      markDirty();
      await renderPage();
    } catch (error) {
      api.showToast("PDF şablonu açılamadı: " + (error.message || "Geçersiz dosya"), true);
    }
  }

  function addField(kind) {
    if (!draft) {
      api.showToast("Önce bir PDF şablonu yükleyin.", true);
      return;
    }
    const firstColumn = sourceOptions().find(function (option) {
      return option.value.startsWith("column:");
    });
    const field = {
      id: uid("pdf-field"),
      kind: kind === "checkbox" ? "checkbox" : "text",
      pageIndex: currentPageIndex,
      recordNumber: selectedField() ? recordNumber(selectedField()) : 1,
      sourceType: firstColumn ? "column" : "static",
      columnKey: firstColumn ? firstColumn.value.slice(7) : "",
      staticText: "",
      x: 0.32,
      y: 0.2,
      width: kind === "checkbox" ? 0.025 : 0.28,
      height: kind === "checkbox" ? 0.018 : 0.045,
      matchValue: "",
      fontFamily: "Arial",
      fontSize: 10,
      bold: false,
      align: "left",
      verticalAlign: "middle",
      overflow: "clip",
      color: "#111827"
    };
    draft.fields.push(field);
    selectFields([field.id]);
    markDirty();
    renderFields();
  }

  function updateSelectedField(event) {
    const field = selectedField();
    if (!field) return;
    field.kind = $("pdf-field-kind").value;
    field.recordNumber = recordNumber({ recordNumber: $("pdf-field-record").value });
    const source = $("pdf-field-source").value;
    if (source.startsWith("column:")) {
      field.sourceType = "column";
      field.columnKey = source.slice(7);
    } else {
      field.sourceType = source || "static";
      field.columnKey = "";
    }
    field.staticText = $("pdf-field-static").value;
    field.matchValue = $("pdf-field-match").value;
    field.fontFamily = $("pdf-field-font").value;
    field.fontSize = clamp(Number($("pdf-field-size").value || 10), 6, 72);
    field.align = $("pdf-field-align").value;
    field.verticalAlign = $("pdf-field-valign").value;
    field.bold = $("pdf-field-bold").checked;
    field.overflow = $("pdf-field-overflow").value;
    field.color = $("pdf-field-color").value;
    $("pdf-field-static-row").hidden = field.sourceType !== "static";
    $("pdf-field-match-row").hidden = field.kind !== "checkbox" || field.sourceType !== "column";
    const checkbox = field.kind === "checkbox";
    $("pdf-text-properties").hidden = checkbox;
    $("pdf-field-bold-row").hidden = checkbox;
    $("pdf-field-overflow-row").hidden = checkbox;
    markDirty();
    if (event && event.target.id === "pdf-field-kind") {
      renderFields();
      return;
    }
    const box = $("pdf-template-fields").querySelector(".pdf-field-box.is-selected");
    if (box) {
      box.title = fieldLabel(field);
      const label = box.querySelector(".pdf-field-check-preview");
      if (checkbox && label) label.title = fieldLabel(field);
      else updateFieldPreview(box, field);
    }
  }

  function deleteField() {
    if (!draft || !selectedFieldIds.size) return;
    draft.fields = draft.fields.filter((field) => !selectedFieldIds.has(field.id));
    selectFields([]);
    markDirty();
    renderFields();
  }

  function refreshSelection() {
    $("pdf-template-fields").querySelectorAll("[data-pdf-field-id]").forEach((box) => {
      box.classList.toggle("is-selected", selectedFieldIds.has(box.dataset.pdfFieldId));
    });
    syncFieldControls();
  }

  function trackPointer(event, move, finish) {
    const pointerId = event.pointerId;
    function onMove(e) {
      if (e.pointerId === pointerId) move(e);
    }
    function stop(e) {
      if (e.pointerId !== pointerId) return;
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", stop);
      document.removeEventListener("pointercancel", stop);
      finish(e);
    }
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", stop);
    document.addEventListener("pointercancel", stop);
  }

  function startMarquee(event) {
    const layer = $("pdf-template-fields");
    const rect = layer.getBoundingClientRect();
    const point = (e) => ({
      x: clamp((e.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((e.clientY - rect.top) / rect.height, 0, 1)
    });
    const start = point(event);
    const previous = event.ctrlKey || event.metaKey ? [...selectedFieldIds] : [];
    const outline = document.createElement("div");
    outline.className = "pdf-field-selection-rect";
    layer.appendChild(outline);
    selectFields(previous);
    refreshSelection();
    function move(e) {
      const p = point(e);
      const left = Math.min(start.x, p.x), right = Math.max(start.x, p.x);
      const top = Math.min(start.y, p.y), bottom = Math.max(start.y, p.y);
      Object.assign(outline.style, {
        left: left * 100 + "%", top: top * 100 + "%",
        width: (right - left) * 100 + "%", height: (bottom - top) * 100 + "%"
      });
      const hits = pageFields().filter((f) => f.x >= left && f.y >= top &&
        f.x + f.width <= right && f.y + f.height <= bottom);
      selectFields([...new Set(previous.concat(hits.map((f) => f.id)))]);
      refreshSelection();
    }
    trackPointer(event, move, () => outline.remove());
  }

  function startFieldPointer(event) {
    if (!draft || event.button !== 0) return;
    event.preventDefault();
    // Metin girişinden çıkıp klavye kısayollarını tasarım yüzeyine yönlendir.
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    const box = event.target.closest("[data-pdf-field-id]");
    if (!box) {
      startMarquee(event);
      return;
    }
    const field = pageFields().find((entry) => entry.id === box.dataset.pdfFieldId);
    if (!field) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      const ids = [...selectedFieldIds];
      selectFields(selectedFieldIds.has(field.id) ? ids.filter((id) => id !== field.id) : ids.concat(field.id));
      refreshSelection();
      return;
    }
    if (!selectedFieldIds.has(field.id)) selectFields([field.id]);
    refreshSelection();
    const resizing = selectedFieldIds.size === 1 && Boolean(event.target.closest("[data-pdf-resize]"));
    const stageRect = $("pdf-template-stage").getBoundingClientRect();
    const startX = event.clientX, startY = event.clientY;
    const fields = selectedFields();
    const bounds = fieldBounds(fields);
    const elements = new Map(Array.from($("pdf-template-fields").querySelectorAll("[data-pdf-field-id]"),
      (element) => [element.dataset.pdfFieldId, element]));
    const originals = fields.map((entry) => ({
      field: entry, box: elements.get(entry.id),
      x: entry.x, y: entry.y, width: entry.width, height: entry.height
    }));
    let frame = 0;
    let moved = false;
    function paint() {
      frame = 0;
      originals.forEach(({ field: f, box: element }) => {
        element.style.left = f.x * 100 + "%";
        element.style.top = f.y * 100 + "%";
        element.style.width = f.width * 100 + "%";
        element.style.height = f.height * 100 + "%";
        if (resizing) updateFieldPreview(element, f);
      });
    }
    function move(e) {
      const dx = (e.clientX - startX) / stageRect.width;
      const dy = (e.clientY - startY) / stageRect.height;
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 2) return;
      moved = true;
      if (resizing) {
        const original = originals[0];
        field.width = clamp(original.width + dx, Math.min(0.001, 1 - field.x), 1 - field.x);
        field.height = clamp(original.height + dy, Math.min(0.001, 1 - field.y), 1 - field.y);
      } else {
        const x = clamp(dx, -bounds.left, 1 - bounds.right);
        const y = clamp(dy, -bounds.top, 1 - bounds.bottom);
        originals.forEach((entry) => {
          entry.field.x = entry.x + x;
          entry.field.y = entry.y + y;
        });
      }
      if (!frame) frame = window.requestAnimationFrame(paint);
    }
    trackPointer(event, move, () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (moved) {
        paint();
        markDirty();
      }
    });
  }

  function saveTemplate() {
    if (!draft) {
      api.showToast("Kaydedilecek PDF şablonu yok.", true);
      return;
    }
    const name = $("pdf-template-name").value.trim();
    if (!name) {
      api.showToast("Şablon adını yazın.", true);
      return;
    }
    draft.name = name;
    draft.updatedAt = new Date().toISOString();
    runAsAdministrator(function () {
      const state = api.getState();
      const list = state.pdfTemplates || (state.pdfTemplates = []);
      const index = list.findIndex(function (template) { return template.id === draft.id; });
      if (index >= 0) list[index] = clone(draft);
      else list.push(clone(draft));
      api.saveState();
      markSaved();
      renderTemplateList();
      resetDeleteButton();
      api.showToast("PDF şablonu kaydedildi.");
    });
  }

  function deleteTemplate() {
    if (!draft) return;
    const now = Date.now();
    if (deleteArmedUntil < now) {
      deleteArmedUntil = now + 3500;
      $("pdf-template-delete").textContent = "Silmek için tekrar basın";
      window.setTimeout(function () {
        if (deleteArmedUntil && deleteArmedUntil <= Date.now()) resetDeleteButton();
      }, 3600);
      return;
    }
    runAsAdministrator(function () {
      const state = api.getState();
      state.pdfTemplates = (state.pdfTemplates || []).filter(function (template) {
        return template.id !== draft.id;
      });
      api.saveState();
      clearDraft();
      api.showToast("PDF şablonu silindi.");
    });
  }

  function openDesigner() {
    const active = activeReference();
    if (!active) {
      api.showToast("Önce bir liste açın.", true);
      return;
    }
    $("pdf-template-context").textContent = active.table.name + " için şablonlar";
    $("pdf-template-modal").hidden = false;
    renderSourceSelect();
    renderTemplateList();
    const first = templates()[0];
    if (first) openDraft(first);
    else clearDraft();
  }

  function closeDesigner() {
    $("pdf-template-modal").hidden = true;
  }

  function exportItems() {
    return api.getOutputItems();
  }

  function openExport() {
    const active = activeReference();
    if (!active) {
      api.showToast("Önce bir liste açın.", true);
      return;
    }
    const rows = templates();
    if (!rows.length) {
      api.showToast("Bu liste için kayıtlı PDF şablonu yok.", true);
      return;
    }
    const items = exportItems();
    if (!items.length) {
      api.showToast("Önce checkbox ile satır seçin veya bir satıra tıklayın.", true);
      return;
    }
    $("pdf-export-template").innerHTML = rows.map(function (template) {
      return '<option value="' + escapeHtml(template.id) + '">' +
        escapeHtml(template.name) + "</option>";
    }).join("");
    $("pdf-export-context").textContent = active.table.name;
    updateExportSummary();
    $("pdf-export-error").hidden = true;
    $("pdf-export-submit").disabled = false;
    $("pdf-export-submit").textContent = "Önizle";
    $("pdf-export-modal").hidden = false;
  }

  function updateExportSummary() {
    const template = templates().find((entry) => entry.id === $("pdf-export-template").value);
    if (!template) return;
    const count = exportItems().length;
    const capacity = recordSlots(template).length;
    $("pdf-export-count").textContent = count + " kayıt PDF'e aktarılacak";
    $("pdf-export-pages").textContent = "Şablon başına " + capacity + " kayıt · " +
      Math.ceil(count / capacity) * (Number(template.pageCount) || 1) + " sayfa";
  }

  function fieldValue(field, item, table) {
    if (field.sourceType === "today") return new Date().toLocaleDateString("tr-TR");
    if (field.sourceType === "operator") return api.operatorName();
    if (field.sourceType === "static") return field.staticText || "";
    if (field.sourceType === "column") {
      const column = api.getColumns(table).find(function (entry) {
        return entry.key === field.columnKey;
      });
      return column ? api.formatCell(column, item[column.key]) : "";
    }
    return "";
  }

  function hexColor(value) {
    const match = /^#([0-9a-f]{6})$/i.exec(value || "");
    if (!match) return "#111827";
    return "#" + match[1];
  }

  function checkboxMarked(field, value) {
    const actual = String(value == null ? "" : value).trim().toLocaleLowerCase("tr-TR");
    if (field.sourceType === "column" && String(field.matchValue || "").trim()) {
      return actual === field.matchValue.trim().toLocaleLowerCase("tr-TR");
    }
    return ["true", "1", "evet", "onaylandı", "✓", "x"].includes(actual);
  }

  const fontDirectory = "assets/vendor/pdf-fonts/liberation-fonts-ttf-2.1.5/";
  const fontFiles = {
    Arial: "LiberationSans",
    Verdana: "LiberationSans",
    "Times New Roman": "LiberationSerif",
    "Courier New": "LiberationMono"
  };

  async function fieldFont(output, fonts, field) {
    const family = fontFiles[field.fontFamily] || fontFiles.Arial;
    const file = family + (field.bold ? "-Bold.ttf" : "-Regular.ttf");
    if (!fonts.has(file)) {
      if (!window.fontkit) throw new Error("PDF yazı tipi kitaplığı yüklenemedi.");
      output.registerFontkit(window.fontkit);
      if (!fontBytesCache.has(file)) {
        fontBytesCache.set(file, fetch(new URL(fontDirectory + file, document.baseURI)).then((response) => {
          if (!response.ok) throw new Error("PDF yazı tipi yüklenemedi.");
          return response.arrayBuffer();
        }).catch((error) => { fontBytesCache.delete(file); throw error; }));
      }
      fonts.set(file, fontBytesCache.get(file).then(async (bytes) => {
        const font = await output.embedFont(bytes, { subset: true });
        fontMetrics.set(font, window.fontkit.create(new Uint8Array(bytes)));
        return font;
      })
        .catch((error) => { fonts.delete(file); throw error; }));
    }
    return fonts.get(file);
  }

  function pdfColor(value) {
    const color = hexColor(value);
    const channels = [1, 3, 5].map(function (index) {
      return Number.parseInt(color.slice(index, index + 2), 16) / 255;
    });
    return window.PDFLib.rgb(...channels);
  }

  // Şablon alanları görünen sayfanın sol üstüne göredir. PDF koordinatlarını
  // CropBox ve sayfa dönüşüne göre aynı hizaya getiririz.
  function pageFrame(page) {
    const { x, y, width, height } = page.getCropBox();
    switch (((page.getRotation().angle % 360) + 360) % 360) {
      case 90: return { width: height, height: width, matrix: [0, 1, -1, 0, x + width, y] };
      case 180: return { width, height, matrix: [-1, 0, 0, -1, x + width, y + height] };
      case 270: return { width: height, height: width, matrix: [0, -1, 1, 0, x, y + height] };
      default: return { width, height, matrix: [1, 0, 0, 1, x, y] };
    }
  }

  function drawCheckbox(page, box, marked, color) {
    const size = Math.min(box.width, box.height);
    page.drawRectangle({
      x: box.x, y: box.top - size, width: size, height: size,
      borderColor: color, borderWidth: Math.min(0.6, size / 6)
    });
    if (!marked) return;
    const point = (x, y) => ({ x: box.x + size * x, y: box.top - size * y });
    const middle = point(0.42, 0.78);
    const thickness = Math.min(1, size / 6);
    page.drawLine({ start: point(0.18, 0.52), end: middle, color, thickness });
    page.drawLine({ start: middle, end: point(0.84, 0.22), color, thickness });
  }

  function wrapLine(line, measure, width) {
    const lines = [];
    let current = "";
    for (const word of line.trim().split(/ +/)) {
      const candidate = current ? current + " " + word : word;
      if (current && measure(candidate) > width) {
        lines.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    lines.push(current);
    return lines;
  }

  // Eski şablonlarda shrink varsayılanı otomatik geliyordu. Yeni varsayılan
  // sabit punto; küçültme yalnız kullanıcı açıkça fit seçerse uygulanır.
  function overflowMode(field) {
    return field.overflow === "fit" || field.overflow === "wrap" ? field.overflow : "clip";
  }

  // Önizleme ve PDF aynı satır bölme, küçültme ve hizalama hesabını kullanır.
  function textLayout(field, value, width, height, measureText) {
    let size = clamp(Number(field.fontSize) || 10, 6, 72);
    const measure = (line) => measureText(line, size);
    let lines = value.split(/\r\n?|\n/).map((line) => line.replace(/\t/g, "    "));
    if (overflowMode(field) === "wrap") {
      lines = lines.flatMap((line) => wrapLine(line, measure, width));
    } else if (overflowMode(field) === "fit") {
      while (size > 5 && (lines.some((line) => measure(line) > width) ||
        lines.length * size * 1.18 > height)) size = Math.max(5, size - 0.5);
    }

    const lineHeight = size * 1.18;
    const spare = height - lines.length * lineHeight;
    const offset = field.verticalAlign === "bottom" ? spare :
      field.verticalAlign === "middle" ? spare / 2 : 0;
    return { size, lines, lineHeight, offset };
  }

  // Harflerin gerçek sınırları: satırın görünmeyen font boşlukları alt ve üst
  // hizalamaya dahil edilmez. Ç, g, p gibi aşağı inen harfler de hesaba katılır.
  function inkBounds(font, lines, size, lineHeight) {
    const metrics = fontMetrics.get(font);
    let top = Infinity, bottom = -Infinity;
    if (metrics) {
      const scale = size / metrics.unitsPerEm;
      lines.forEach((line, index) => {
        const run = metrics.layout(line);
        run.glyphs.forEach((glyph, glyphIndex) => {
          const bounds = glyph.bbox;
          if (!bounds || bounds.maxY <= bounds.minY) return;
          const shift = run.positions[glyphIndex].yOffset || 0;
          top = Math.min(top, index * lineHeight - (bounds.maxY + shift) * scale);
          bottom = Math.max(bottom, index * lineHeight - (bounds.minY + shift) * scale);
        });
      });
    }
    if (!Number.isFinite(top)) {
      top = -font.heightAtSize(size, { descender: false });
      bottom = (lines.length - 1) * lineHeight;
    }
    return { top, bottom };
  }

  function positionedText(field, value, width, height, font) {
    const { size, lines, lineHeight } = textLayout(field, value, width, height,
      (line, points) => font.widthOfTextAtSize(line, points));
    const measure = (line) => font.widthOfTextAtSize(line, size);
    const bounds = inkBounds(font, lines, size, lineHeight);
    const spare = height - (bounds.bottom - bounds.top);
    const offset = field.verticalAlign === "bottom" ? spare : field.verticalAlign === "middle" ? spare / 2 : 0;
    const baseline = offset - bounds.top;
    return { size, lines: lines.map((text, index) => {
      const spareWidth = width - measure(text);
      const x = field.align === "right" ? spareWidth : field.align === "center" ? spareWidth / 2 : 0;
      return { text, x, y: baseline + index * lineHeight };
    }) };
  }

  function drawTextField(page, box, field, value, font, color) {
    const pdf = window.PDFLib;
    const { size, lines } = positionedText(field, value, box.width, box.height, font);

    // PDF kırpma alanı taşan yazıyı gizler; kalan yazı gerçek metindir.
    page.pushOperators(pdf.pushGraphicsState(),
      pdf.rectangle(box.x, box.top - box.height, box.width, box.height), pdf.clip(), pdf.endPath());
    lines.forEach(function (line) {
      if (!line.text) return;
      page.drawText(line.text, { x: box.x + line.x, y: box.top - line.y, font, size, color });
    });
    page.pushOperators(pdf.popGraphicsState());
  }

  async function drawPageFields(output, page, fields, records, table, fonts) {
    if (!fields.length) return;
    const pdf = window.PDFLib;
    const frame = pageFrame(page);
    page.pushOperators(pdf.pushGraphicsState(), pdf.concatTransformationMatrix(...frame.matrix));
    for (const field of fields) {
      const item = records.get(recordNumber(field));
      if (!item) continue;
      const box = {
        x: field.x * frame.width, top: (1 - field.y) * frame.height,
        width: field.width * frame.width, height: field.height * frame.height
      };
      if (!(box.width > 0 && box.height > 0)) continue;
      const raw = fieldValue(field, item, table);
      const color = pdfColor(field.color);
      if (field.kind === "checkbox") {
        drawCheckbox(page, box, checkboxMarked(field, raw), color);
      } else {
        const value = String(raw ?? "").normalize("NFC");
        if (!value.trim()) continue;
        const font = await fieldFont(output, fonts, field);
        drawTextField(page, box, field, value, font, color);
      }
    }
    page.pushOperators(pdf.popGraphicsState());
  }

  function downloadPdf(bytes, fileName) {
    const blob = new Blob([bytes], { type: "application/pdf" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName.replace(/[\\/:*?"<>|]/g, "-");
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  // PDF'i önce bellekte hazırlarız. İndirme işlemini ayrı tutmak, aynı üretim
  // kodunun hem uygulamada hem de otomatik testlerde kullanılmasını sağlar.
  async function buildPdfBytes(template, items, table) {
    if (!window.PDFLib) throw new Error("PDF oluşturma kitaplığı yüklenemedi.");
    const source = await window.PDFLib.PDFDocument.load(base64ToBytes(template.pdfData));
    const output = await window.PDFLib.PDFDocument.create();
    const sourceIndices = source.getPageIndices();
    const fonts = new Map();

    const slots = recordSlots(template);
    for (let offset = 0; offset < items.length; offset += slots.length) {
      const records = new Map(slots.map((slot, index) => [slot, items[offset + index]]));
      const copiedPages = await output.copyPages(source, sourceIndices);
      for (let pageIndex = 0; pageIndex < copiedPages.length; pageIndex += 1) {
        const page = copiedPages[pageIndex];
        output.addPage(page);
        const pageFields = (template.fields || []).filter(function (field) {
          return Number(field.pageIndex || 0) === pageIndex;
        });
        await drawPageFields(output, page, pageFields, records, table, fonts);
      }
    }

    output.setTitle(template.name || "Doldurulmuş Form");
    output.setCreator("Ar-Ge Numune Depo");
    return output.save();
  }

  function closeOutputPreview() {
    window.clearTimeout(outputZoomTimer);
    const previous = outputPreview;
    outputPreview = null;
    if (previous) {
      if (previous.renderTask) previous.renderTask.cancel();
      previous.loading.destroy().catch(() => {});
    }
    $("pdf-output-preview-modal").hidden = true;
    $("pdf-output-canvas").hidden = true;
    $("pdf-output-canvas").width = 1;
    $("pdf-output-canvas").height = 1;
    $("pdf-export-modal").hidden = false;
  }

  async function renderOutputPage() {
    const preview = outputPreview;
    if (!preview || !preview.document) return;
    const sequence = ++preview.sequence;
    const status = $("pdf-output-status");
    const canvas = $("pdf-output-canvas");
    status.hidden = false;
    status.textContent = "Sayfa hazırlanıyor…";
    canvas.hidden = true;
    $("pdf-output-prev").disabled = preview.page <= 1;
    $("pdf-output-next").disabled = preview.page >= preview.document.numPages;
    $("pdf-output-page-label").textContent = "Sayfa " + preview.page + " / " + preview.document.numPages;
    if (preview.renderTask) {
      const previous = preview.renderTask;
      previous.cancel();
      try { await previous.promise; } catch (_) { /* Önceki çizim iptal edildi. */ }
    }
    if (outputPreview !== preview || sequence !== preview.sequence) return;
    try {
      const page = await preview.document.getPage(preview.page);
      if (outputPreview !== preview || sequence !== preview.sequence) return;
      const base = page.getViewport({ scale: 1 });
      const scroll = $("pdf-output-scroll");
      const zoom = $("pdf-output-zoom");
      const fitScale = Math.max(0.1, Math.min((scroll.clientWidth - 36) / base.width,
        (scroll.clientHeight - 36) / base.height));
      if (preview.fit) zoom.value = clamp(Math.round(fitScale / 1.15 * 100), Number(zoom.min), Number(zoom.max));
      const scale = Number(zoom.value) / 100 * 1.15;
      $("pdf-output-zoom-value").textContent = zoom.value + "%";
      const viewport = page.getViewport({ scale });
      const ratio = Math.min(window.devicePixelRatio || 1, 2,
        Math.sqrt(16000000 / (viewport.width * viewport.height)), 8192 / Math.max(viewport.width, viewport.height));
      const pixels = page.getViewport({ scale: scale * ratio });
      canvas.width = Math.ceil(pixels.width);
      canvas.height = Math.ceil(pixels.height);
      canvas.style.width = Math.ceil(viewport.width) + "px";
      canvas.style.height = Math.ceil(viewport.height) + "px";
      const task = page.render({ canvasContext: canvas.getContext("2d"), viewport: pixels });
      preview.renderTask = task;
      await task.promise;
      if (outputPreview !== preview || sequence !== preview.sequence) return;
      preview.renderTask = null;
      status.hidden = true;
      canvas.hidden = false;
    } catch (error) {
      if (outputPreview !== preview || sequence !== preview.sequence || error.name === "RenderingCancelledException") return;
      status.textContent = "Sayfa önizlenemedi. Başka bir sayfayı deneyebilirsiniz.";
    }
  }

  function changeOutputPage(delta) {
    if (!outputPreview || !outputPreview.document) return;
    outputPreview.page = clamp(outputPreview.page + delta, 1, outputPreview.document.numPages);
    $("pdf-output-scroll").scrollTop = 0;
    renderOutputPage();
  }

  // İndirme ve önizleme aynı PDF baytlarını kullanır; veriler yeniden okunmaz.
  async function openOutputPreview(bytes, fileName, sequence) {
    const pdfjs = await loadPdfJs();
    if (sequence !== exportSequence) return;
    const loading = pdfjs.getDocument({ data: bytes.slice(), disableWasm: true });
    let parsed;
    try { parsed = await loading.promise; }
    catch (error) { await loading.destroy().catch(() => {}); throw error; }
    if (sequence !== exportSequence) {
      await loading.destroy();
      return;
    }
    outputPreview = { bytes, fileName, loading, document: parsed, page: 1, sequence: 0, renderTask: null, fit: true };
    $("pdf-output-preview-name").textContent = fileName;
    $("pdf-output-zoom").value = "100";
    $("pdf-output-scroll").scrollTop = 0;
    $("pdf-output-scroll").scrollLeft = 0;
    $("pdf-export-modal").hidden = true;
    $("pdf-output-preview-modal").hidden = false;
    $("pdf-output-preview-modal").querySelector('[data-pdf-action="close-output-preview"]').focus();
    await renderOutputPage();
  }

  function downloadOutput() {
    if (!outputPreview) return;
    downloadPdf(outputPreview.bytes, outputPreview.fileName);
    closeOutputPreview();
    $("pdf-export-modal").hidden = true;
    api.showToast("PDF indirildi.");
  }

  function openNativePdfViewer() {
    if (!outputPreview) return;
    const url = URL.createObjectURL(new Blob([outputPreview.bytes], { type: "application/pdf" }));
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  let outputZoomTimer = 0;
  function setOutputZoom(value) {
    if (!outputPreview) return;
    outputPreview.fit = false;
    const zoom = $("pdf-output-zoom");
    zoom.value = clamp(Number(value), Number(zoom.min), Number(zoom.max));
    $("pdf-output-zoom-value").textContent = zoom.value + "%";
    window.clearTimeout(outputZoomTimer);
    outputZoomTimer = window.setTimeout(renderOutputPage, 90);
  }

  function closeExport() {
    exportSequence += 1;
    $("pdf-export-modal").hidden = true;
  }

  async function createPdf() {
    const active = activeReference();
    const templateId = $("pdf-export-template").value;
    const template = templates().find(function (entry) { return entry.id === templateId; });
    const items = exportItems();
    if (!active || !template || !items.length) return;
    const submit = $("pdf-export-submit");
    if (submit.disabled) return;
    const sequence = ++exportSequence;
    submit.disabled = true;
    submit.textContent = "PDF hazırlanıyor…";
    $("pdf-export-error").hidden = true;
    try {
      const bytes = await buildPdfBytes(template, items, active.table);
      if (sequence !== exportSequence) return;
      await openOutputPreview(bytes, (template.name || "PDF Formu") + "-" + items.length + "-kayit.pdf", sequence);
    } catch (error) {
      if (sequence !== exportSequence) return;
      $("pdf-export-error").textContent = error.message || "PDF oluşturulamadı.";
      $("pdf-export-error").hidden = false;
    } finally {
      if (sequence === exportSequence) {
        submit.disabled = false;
        submit.textContent = "Önizle";
      }
    }
  }

  function handleAction(action) {
    const actions = {
      "close-designer": closeDesigner,
      "upload-template": function () { $("pdf-template-file-input").click(); },
      "delete-template": deleteTemplate,
      "previous-page": function () {
        if (!previewDocument) return;
        currentPageIndex = Math.max(0, currentPageIndex - 1);
        selectFields([]);
        renderPage();
      },
      "next-page": function () {
        if (!previewDocument) return;
        currentPageIndex = Math.min(previewDocument.numPages - 1, currentPageIndex + 1);
        selectFields([]);
        renderPage();
      },
      "add-field": function () { addField("text"); },
      "add-checkbox": function () { addField("checkbox"); },
      "delete-field": deleteField,
      "copy-fields": copyFields,
      "paste-fields": pasteFields,
      "apply-group-record": applyGroupRecord,
      "save-template": saveTemplate,
      "close-export": closeExport,
      "close-output-preview": closeOutputPreview,
      "download-output": downloadOutput,
      "native-pdf-viewer": openNativePdfViewer,
      "output-fit": function () { if (outputPreview) { outputPreview.fit = true; renderOutputPage(); } },
      "output-prev": function () { changeOutputPage(-1); },
      "output-next": function () { changeOutputPage(1); },
      "create-pdf": createPdf
    };
    if (actions[action]) actions[action]();
  }

  function bindEvents() {
    document.addEventListener("click", function (event) {
      const action = event.target.closest("[data-pdf-action]");
      if (action) {
        event.preventDefault();
        handleAction(action.dataset.pdfAction);
      }
    });
    $("pdf-template-list").addEventListener("click", function (event) {
      const button = event.target.closest("[data-pdf-template-id]");
      if (!button) return;
      const template = templates().find(function (entry) {
        return entry.id === button.dataset.pdfTemplateId;
      });
      if (template) openDraft(template);
    });
    $("pdf-template-file-input").addEventListener("change", function () {
      const file = this.files && this.files[0];
      this.value = "";
      if (file) uploadTemplate(file);
    });
    $("pdf-template-name").addEventListener("input", markDirty);
    $("pdf-template-zoom").addEventListener("input", function () { setZoom(this.value); });
    $("pdf-template-stage-scroll").addEventListener("wheel", function (event) {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (!previewDocument || !event.deltaY) return;
      const slider = $("pdf-template-zoom");
      setZoom(Number(slider.value) + (event.deltaY < 0 ? 20 : -20), event);
    }, { passive: false });
    $("pdf-export-template").addEventListener("change", updateExportSummary);
    $("pdf-template-sample").addEventListener("change", renderFields);
    $("pdf-output-zoom").addEventListener("input", function () { setOutputZoom(this.value); });
    $("pdf-output-scroll").addEventListener("wheel", function (event) {
      if (!event.ctrlKey || !outputPreview) return;
      event.preventDefault();
      setOutputZoom(Number($("pdf-output-zoom").value) + (event.deltaY < 0 ? 20 : -20));
    }, { passive: false });
    $("pdf-template-fields").addEventListener("pointerdown", startFieldPointer);
    [
      "pdf-field-kind", "pdf-field-record", "pdf-field-source", "pdf-field-static", "pdf-field-match", "pdf-field-font", "pdf-field-size",
      "pdf-field-align", "pdf-field-valign", "pdf-field-bold",
      "pdf-field-overflow", "pdf-field-color"
    ].forEach(function (id) {
      $(id).addEventListener(["pdf-field-static", "pdf-field-match", "pdf-field-size"].includes(id) ? "input" : "change", updateSelectedField);
    });
    document.addEventListener("keydown", function (event) {
      if (!$("pdf-template-modal").hidden && draft &&
          !event.target.matches("input, textarea, select, [contenteditable=true]") &&
          (event.ctrlKey || event.metaKey)) {
        const action = { a: () => { selectFields(pageFields().map((f) => f.id)); refreshSelection(); },
          c: copyFields, v: pasteFields }[event.key.toLowerCase()];
        if (action) { event.preventDefault(); action(); return; }
      }
      if (event.key === "Delete" && !$("pdf-template-modal").hidden &&
          !event.target.matches("input, textarea, select")) {
        deleteField();
      }
      if (event.key === "Escape") {
        if (!$("pdf-output-preview-modal").hidden) closeOutputPreview();
        else if (!$("pdf-export-modal").hidden) closeExport();
        else if (!$("pdf-template-modal").hidden) closeDesigner();
      }
    });
  }

  function initialize(options) {
    api = options;
    if (initialized) return;
    initialized = true;
    bindEvents();
  }

  window.DepoPdfTemplates = {
    initialize: initialize,
    openDesigner: openDesigner,
    openExport: openExport,
    _test: {
      bytesToBase64: bytesToBase64,
      base64ToBytes: base64ToBytes,
      fieldValue: fieldValue,
      checkboxMarked: checkboxMarked,
      recordSlots: recordSlots,
      duplicateFields: duplicateFields,
      textLayout: textLayout,
      positionedText: positionedText,
      buildPdfBytes: buildPdfBytes
    }
  };
}());
