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
  let dirty = false;
  let renderSequence = 0;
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

  function fieldLabel(field) {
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
    controls.hidden = !field;
    $("pdf-field-help").textContent = field
      ? "Alanı sürükleyebilir, sağ alt köşesinden boyutlandırabilirsiniz."
      : "Düzenlemek için sayfa üzerindeki bir alanı seçin.";
    if (!field) return;

    const checkbox = field.kind === "checkbox";
    $("pdf-field-kind").value = checkbox ? "checkbox" : "text";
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
    $("pdf-field-overflow").value = field.overflow || "shrink";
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
      return '<div class="pdf-field-box' + (field.id === selectedFieldId ? " is-selected" : "") +
        '" data-pdf-field-id="' + escapeHtml(field.id) + '" style="left:' +
        (field.x * 100) + "%;top:" + (field.y * 100) + "%;width:" +
        (field.width * 100) + "%;height:" + (field.height * 100) + '%">' +
        (field.kind === "checkbox"
          ? '<span class="pdf-field-check-preview" title="' + escapeHtml(fieldLabel(field)) + '">☐</span>'
          : "<span>" + escapeHtml(fieldLabel(field)) + "</span>") +
        '<i class="pdf-field-resize" data-pdf-resize></i></div>';
    }).join("");
    syncFieldControls();
  }

  async function renderPage() {
    const sequence = ++renderSequence;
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
    const zoom = Number($("pdf-template-zoom").value || 100) / 100;
    const viewport = page.getViewport({ scale: 1.15 * zoom });
    const pixelRatio = Math.min(2, window.devicePixelRatio || 1);
    const renderViewport = page.getViewport({ scale: 1.15 * zoom * pixelRatio });
    const canvas = $("pdf-template-canvas");
    canvas.width = Math.ceil(renderViewport.width);
    canvas.height = Math.ceil(renderViewport.height);
    canvas.style.width = Math.ceil(viewport.width) + "px";
    canvas.style.height = Math.ceil(viewport.height) + "px";
    stage.style.width = Math.ceil(viewport.width) + "px";
    stage.style.height = Math.ceil(viewport.height) + "px";
    await page.render({
      canvasContext: canvas.getContext("2d"),
      viewport: renderViewport
    }).promise;
    if (sequence !== renderSequence) return;

    stage.hidden = false;
    empty.hidden = true;
    $("pdf-template-page-label").textContent = "Sayfa " +
      (currentPageIndex + 1) + " / " + pageCount;
    renderFields();
  }

  async function openDraft(template) {
    draft = clone(template);
    draft.fields = Array.isArray(draft.fields) ? draft.fields : [];
    selectedFieldId = "";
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
    selectedFieldId = "";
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
      selectedFieldId = "";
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
      overflow: "shrink",
      color: "#111827"
    };
    draft.fields.push(field);
    selectedFieldId = field.id;
    markDirty();
    renderFields();
  }

  function updateSelectedField(event) {
    const field = selectedField();
    if (!field) return;
    field.kind = $("pdf-field-kind").value;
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
      const label = box.querySelector("span");
      if (checkbox) label.title = fieldLabel(field);
      else label.textContent = fieldLabel(field);
    }
  }

  function deleteField() {
    if (!draft || !selectedFieldId) return;
    draft.fields = draft.fields.filter(function (field) {
      return field.id !== selectedFieldId;
    });
    selectedFieldId = "";
    markDirty();
    renderFields();
  }

  function startFieldPointer(event) {
    const box = event.target.closest("[data-pdf-field-id]");
    if (!box || !draft) return;
    const field = (draft.fields || []).find(function (entry) {
      return entry.id === box.dataset.pdfFieldId;
    });
    if (!field) return;
    event.preventDefault();
    selectedFieldId = field.id;
    $("pdf-template-fields").querySelectorAll(".pdf-field-box.is-selected").forEach(function (entry) {
      entry.classList.remove("is-selected");
    });
    box.classList.add("is-selected");
    syncFieldControls();

    const resizing = Boolean(event.target.closest("[data-pdf-resize]"));
    const stageRect = $("pdf-template-stage").getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    const original = {
      x: field.x,
      y: field.y,
      width: field.width,
      height: field.height
    };
    let frame = 0;

    function paint() {
      frame = 0;
      box.style.left = (field.x * 100) + "%";
      box.style.top = (field.y * 100) + "%";
      box.style.width = (field.width * 100) + "%";
      box.style.height = (field.height * 100) + "%";
    }

    function move(moveEvent) {
      const dx = (moveEvent.clientX - startX) / stageRect.width;
      const dy = (moveEvent.clientY - startY) / stageRect.height;
      if (resizing) {
        field.width = clamp(original.width + dx, 0.03, 1 - field.x);
        field.height = clamp(original.height + dy, 0.02, 1 - field.y);
      } else {
        field.x = clamp(original.x + dx, 0, 1 - field.width);
        field.y = clamp(original.y + dy, 0, 1 - field.height);
      }
      if (!frame) frame = window.requestAnimationFrame(paint);
    }

    function stop() {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", stop);
      if (frame) window.cancelAnimationFrame(frame);
      paint();
      markDirty();
    }

    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", stop);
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
    $("pdf-export-count").textContent = items.length + " kayıt PDF'e aktarılacak";
    $("pdf-export-error").hidden = true;
    $("pdf-export-submit").disabled = false;
    $("pdf-export-modal").hidden = false;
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

  function drawCheckbox(context, field, value, pageWidth, pageHeight, scale) {
    const x = field.x * pageWidth * scale;
    const y = field.y * pageHeight * scale;
    const size = Math.min(field.width * pageWidth, field.height * pageHeight) * scale;
    context.save();
    context.strokeStyle = hexColor(field.color);
    context.lineWidth = Math.max(1, scale * 0.6);
    context.strokeRect(x, y, size, size);
    if (checkboxMarked(field, value)) {
      context.lineWidth = Math.max(1.5, scale);
      context.beginPath();
      context.moveTo(x + size * 0.18, y + size * 0.52);
      context.lineTo(x + size * 0.42, y + size * 0.78);
      context.lineTo(x + size * 0.84, y + size * 0.22);
      context.stroke();
    }
    context.restore();
  }

  function setCanvasFont(context, field, size) {
    context.font = (field.bold ? "700 " : "400 ") + size + "px " +
      '"' + (field.fontFamily || "Arial").replaceAll('"', "") + '", sans-serif';
  }

  function wrapText(context, text, width) {
    const paragraphs = String(text || "").split(/\r?\n/);
    const lines = [];
    paragraphs.forEach(function (paragraph) {
      const words = paragraph.split(/\s+/).filter(Boolean);
      if (!words.length) {
        lines.push("");
        return;
      }
      let line = words.shift();
      words.forEach(function (word) {
        const candidate = line + " " + word;
        if (context.measureText(candidate).width <= width) line = candidate;
        else {
          lines.push(line);
          line = word;
        }
      });
      lines.push(line);
    });
    return lines;
  }

  function drawField(context, field, value, pageWidth, pageHeight, scale) {
    const x = field.x * pageWidth * scale;
    const y = field.y * pageHeight * scale;
    const width = field.width * pageWidth * scale;
    const height = field.height * pageHeight * scale;
    let size = clamp(Number(field.fontSize || 10), 6, 72) * scale;
    const minimumSize = 5 * scale;
    const text = String(value == null ? "" : value);
    if (!text) return;

    context.save();
    context.beginPath();
    context.rect(x, y, width, height);
    context.clip();
    context.fillStyle = hexColor(field.color);
    context.textBaseline = "top";
    context.textAlign = field.align || "left";

    let lines;
    if (field.overflow === "wrap") {
      setCanvasFont(context, field, size);
      lines = wrapText(context, text, width);
    } else {
      lines = text.split(/\r?\n/);
      setCanvasFont(context, field, size);
      if (field.overflow === "shrink") {
        while (size > minimumSize) {
          const longest = Math.max.apply(null, lines.map(function (line) {
            return context.measureText(line).width;
          }));
          const totalHeight = lines.length * size * 1.18;
          if (longest <= width && totalHeight <= height) break;
          size -= 0.5 * scale;
          setCanvasFont(context, field, size);
        }
      }
    }

    const lineHeight = size * 1.18;
    const visibleLines = lines.slice(0, Math.max(1, Math.floor(height / lineHeight)));
    const textHeight = visibleLines.length * lineHeight;
    let top = y;
    if (field.verticalAlign === "middle") top = y + Math.max(0, (height - textHeight) / 2);
    if (field.verticalAlign === "bottom") top = y + Math.max(0, height - textHeight);
    let textX = x;
    if (field.align === "center") textX = x + width / 2;
    if (field.align === "right") textX = x + width;
    visibleLines.forEach(function (line, index) {
      context.fillText(line, textX, top + index * lineHeight);
    });
    context.restore();
  }

  function overlayPng(template, pageIndex, item, table, pageWidth, pageHeight) {
    const scale = 2;
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(pageWidth * scale);
    canvas.height = Math.ceil(pageHeight * scale);
    const context = canvas.getContext("2d");
    (template.fields || []).filter(function (field) {
      return Number(field.pageIndex || 0) === pageIndex;
    }).forEach(function (field) {
      const value = fieldValue(field, item, table);
      if (field.kind === "checkbox") {
        drawCheckbox(context, field, value, pageWidth, pageHeight, scale);
      } else {
        drawField(context, field, value, pageWidth, pageHeight, scale);
      }
    });
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (!blob) {
          reject(new Error("PDF yazı katmanı oluşturulamadı."));
          return;
        }
        blob.arrayBuffer().then(function (buffer) {
          resolve(new Uint8Array(buffer));
        }, reject);
      }, "image/png");
    });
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

    for (const item of items) {
      const copiedPages = await output.copyPages(source, sourceIndices);
      for (let pageIndex = 0; pageIndex < copiedPages.length; pageIndex += 1) {
        const page = copiedPages[pageIndex];
        output.addPage(page);
        const pageFields = (template.fields || []).filter(function (field) {
          return Number(field.pageIndex || 0) === pageIndex;
        });
        if (!pageFields.length) continue;
        const size = page.getSize();
        const pngBytes = await overlayPng(template, pageIndex, item, table, size.width, size.height);
        const image = await output.embedPng(pngBytes);
        page.drawImage(image, { x: 0, y: 0, width: size.width, height: size.height });
      }
    }

    output.setTitle(template.name || "Doldurulmuş Form");
    output.setCreator("Ar-Ge Numune Depo");
    return output.save();
  }

  async function generatePdf(template, items, table) {
    const bytes = await buildPdfBytes(template, items, table);
    downloadPdf(bytes, (template.name || "PDF Formu") + "-" + items.length + "-kayit.pdf");
  }

  async function createPdf() {
    const active = activeReference();
    const templateId = $("pdf-export-template").value;
    const template = templates().find(function (entry) { return entry.id === templateId; });
    const items = exportItems();
    if (!active || !template || !items.length) return;
    const submit = $("pdf-export-submit");
    submit.disabled = true;
    submit.textContent = "PDF hazırlanıyor…";
    $("pdf-export-error").hidden = true;
    try {
      await generatePdf(template, items, active.table);
      $("pdf-export-modal").hidden = true;
      api.showToast(items.length + " kayıt PDF dosyasına aktarıldı.");
    } catch (error) {
      $("pdf-export-error").textContent = error.message || "PDF oluşturulamadı.";
      $("pdf-export-error").hidden = false;
    } finally {
      submit.disabled = false;
      submit.textContent = "PDF Oluştur";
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
        selectedFieldId = "";
        renderPage();
      },
      "next-page": function () {
        if (!previewDocument) return;
        currentPageIndex = Math.min(previewDocument.numPages - 1, currentPageIndex + 1);
        selectedFieldId = "";
        renderPage();
      },
      "add-field": function () { addField("text"); },
      "add-checkbox": function () { addField("checkbox"); },
      "delete-field": deleteField,
      "save-template": saveTemplate,
      "close-export": function () { $("pdf-export-modal").hidden = true; },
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
    $("pdf-template-zoom").addEventListener("input", renderPage);
    $("pdf-template-fields").addEventListener("pointerdown", startFieldPointer);
    [
      "pdf-field-kind", "pdf-field-source", "pdf-field-static", "pdf-field-match", "pdf-field-font", "pdf-field-size",
      "pdf-field-align", "pdf-field-valign", "pdf-field-bold",
      "pdf-field-overflow", "pdf-field-color"
    ].forEach(function (id) {
      $(id).addEventListener(["pdf-field-static", "pdf-field-match", "pdf-field-size"].includes(id) ? "input" : "change", updateSelectedField);
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Delete" && !$("pdf-template-modal").hidden &&
          !event.target.matches("input, textarea, select")) {
        deleteField();
      }
      if (event.key === "Escape") {
        if (!$("pdf-export-modal").hidden) $("pdf-export-modal").hidden = true;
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
      buildPdfBytes: buildPdfBytes
    }
  };
}());
