(() => {
  const ns = "http://www.w3.org/2000/svg";
  const dimensions = { width: 960, height: 540 };
  const labels = { rect: "Rectangle", ellipse: "Ellipse", line: "Ligne", text: "Texte", path: "Chemin" };
  const equipment = {
    "Pompe": [
      { type: "line", x: -17, y: 24, w: 82, h: 0, strokeWidth: 9 },
      { type: "ellipse", x: 0, y: 0, w: 48, h: 48, fill: "#3585a1", role: "signal" },
      { type: "path", x: 15, y: 12, d: "M 0 0 L 22 12 L 0 24 Z", fill: "#e9f4f6", stroke: "none" },
    ],
    "Vanne": [
      { type: "line", x: -12, y: 20, w: 75, h: 0, strokeWidth: 7 },
      { type: "path", x: 0, y: 3, d: "M 0 0 L 51 34 L 51 0 L 0 34 Z", fill: "#3585a1", role: "signal" },
    ],
    "Cuve": [
      { type: "rect", x: 0, y: 11, w: 72, h: 76, fill: "#dce7e4" },
      { type: "rect", x: 2, y: 46, w: 68, h: 39, fill: "#3585a1", stroke: "none" },
      { type: "ellipse", x: 0, y: 0, w: 72, h: 22, fill: "#eef2ef" },
    ],
    "Conduite": [
      { type: "path", d: "M 0 0 H 74 Q 86 0 86 12 V 45", fill: "none", strokeWidth: 9 },
    ],
    "Mesure": [
      { type: "rect", x: 0, y: 0, w: 106, h: 36, fill: "#e4eff0" },
      { type: "text", x: 10, y: 0, w: 85, h: 36, text: "—", fill: "#183a43", fontSize: 19, role: "signal" },
    ],
    "Voyant": [
      { type: "ellipse", x: 0, y: 0, w: 30, h: 30, fill: "#3b9270", role: "signal" },
    ],
  };
  const symbols = { Pompe: "⏵", Vanne: "⋈", Cuve: "▤", Conduite: "┓", Mesure: "↥", Voyant: "●", rect: "▭", ellipse: "○", line: "╱", text: "T", path: "⌁" };
  const isRecord = value => value && typeof value === "object" && !Array.isArray(value);
  const validColor = value => /^#[\da-f]{6}$/i.test(value);
  const safePath = value => typeof value === "string" && value.length <= 2000 && /^[\s.,+\-\dEeMmZzLlHhVvCcSsQqTtAa]*$/.test(value);
  const numeric = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const shapeId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16).padStart(8, "0")).join("");
  const bindingHeader = ["instance", "champ", "variable"];
  const variableHeader = ["nom", "definition_json"];
  const variableName = variable => typeof variable === "string" ? variable : variable?.name ?? variable?.id;
  const formula = /^[\s]*[=+\-@]|^[\t\r\n]/;
  const svgNumber = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const svgGeometry = {
    rect: ["x", "y", "width", "height"],
    ellipse: ["cx", "cy", "rx", "ry"],
    circle: ["cx", "cy", "r"],
    line: ["x1", "y1", "x2", "y2"],
    path: ["d"],
    text: ["x", "y", "font-size", "font-family"],
  };

  function readSvg(source) {
    if (/<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/i.test(source)) throw new Error("Le fichier SVG contient une déclaration non prise en charge.");
    const root = new DOMParser().parseFromString(source, "image/svg+xml").documentElement;
    if (root.localName !== "svg" || root.namespaceURI !== ns || root.querySelector("parsererror")) {
      throw new Error("Le fichier SVG est invalide.");
    }

    function attributes(node, allowed) {
      for (const attribute of node.attributes) {
        if (attribute.namespaceURI || !allowed.includes(attribute.name)) {
          if (node === root && attribute.name === "xmlns" && attribute.value === ns) continue;
          throw new Error(`Attribut SVG non pris en charge : ${node.localName} / ${attribute.name}.`);
        }
      }
    }

    function measure(value) {
      const parsed = Number(value);
      if (!svgNumber.test(value) || !Number.isFinite(parsed) || Math.abs(parsed) > 1_000_000) {
        throw new Error(`Mesure SVG non prise en charge : ${value}.`);
      }
      return parsed;
    }

    function number(node, name, fallback = 0) {
      return node.hasAttribute(name) ? measure(node.getAttribute(name).trim().replace(/px$/i, "")) : fallback;
    }

    function color(node, name, fallback) {
      const value = (node.getAttribute(name) ?? fallback).trim().toLowerCase();
      if (value === "none" || validColor(value)) return value;
      if (/^#[\da-f]{3}$/.test(value)) return "#" + [...value.slice(1)].map(char => char.repeat(2)).join("");
      if (value === "black") return "#000000";
      if (value === "white") return "#ffffff";
      throw new Error(`Couleur SVG non prise en charge : ${value}. Utilisez #RRGGBB ou none.`);
    }

    attributes(root, ["viewBox", "width", "height", "version"]);
    const viewBox = root.getAttribute("viewBox");
    const viewport = viewBox === null
      ? [0, 0, number(root, "width", dimensions.width), number(root, "height", dimensions.height)]
      : viewBox.trim().split(/[,\s]+/).map(measure);
    const [originX, originY, width, height] = viewport;
    if (viewport.length !== 4 || width <= 0 || height <= 0) throw new Error("Le cadrage SVG est invalide.");
    const scale = Math.min(dimensions.width / width, dimensions.height / height);
    const offsetX = (dimensions.width - width * scale) / 2 - originX * scale;
    const offsetY = (dimensions.height - height * scale) / 2 - originY * scale;

    const shapes = [];
    for (const node of root.children) {
      const kind = node.localName;
      if (node.namespaceURI !== ns || node.children.length) throw new Error(`Élément SVG non pris en charge : ${kind}.`);
      if (kind === "title" || kind === "desc") { attributes(node, []); continue; }
      if (!Object.hasOwn(svgGeometry, kind)) throw new Error(`Élément SVG non pris en charge : ${kind}.`);
      attributes(node, [...svgGeometry[kind], "id", "fill", "stroke", "stroke-width"]);
      if (shapes.length >= 250) throw new Error("Le fichier SVG contient plus de 250 formes.");

      const n = (field, fallback) => number(node, field, fallback);
      const type = kind === "circle" ? "ellipse" : kind;
      const shape = {
        id: shapeId(), type, x: 0, y: 0, w: 1, h: 1, text: "", binding: "",
        fill: color(node, "fill", kind === "line" ? "none" : "black"),
        stroke: color(node, "stroke", "none"), strokeWidth: n("stroke-width", 1) * (type === "path" ? 1 : scale),
      };
      if (shape.strokeWidth < 0) throw new Error("L’épaisseur du contour SVG est invalide.");
      if (kind === "rect") Object.assign(shape, { x: n("x"), y: n("y"), w: n("width"), h: n("height") });
      if (type === "ellipse") {
        const rx = n(kind === "circle" ? "r" : "rx");
        const ry = n(kind === "circle" ? "r" : "ry");
        Object.assign(shape, { x: n("cx") - rx, y: n("cy") - ry, w: rx * 2, h: ry * 2 });
      }
      if (type === "line") Object.assign(shape, { x: n("x1"), y: n("y1"), w: n("x2") - n("x1"), h: n("y2") - n("y1") });
      if (type === "path") {
        const d = node.getAttribute("d") ?? "";
        if (!safePath(d) || !/^\s*[mM]/.test(d)) throw new Error("Le tracé SVG est invalide ou trop long.");
        Object.assign(shape, { d, pathScale: scale });
      }
      if (type === "text") {
        const text = node.textContent.replace(/\s+/g, " ").trim();
        const family = node.getAttribute("font-family") ?? "sans-serif";
        const fontSize = n("font-size", 16) * scale;
        if (text.length > 200 || family !== "sans-serif" || fontSize <= 0) throw new Error("Le texte SVG dépasse la limite ou utilise une police non prise en charge.");
        Object.assign(shape, { x: n("x"), y: n("y"), text, fontSize, textBaseline: "alphabetic" });
      }
      if (type !== "line" && (shape.w <= 0 || shape.h <= 0)) throw new Error(`Dimensions SVG invalides : ${kind}.`);
      shape.x = shape.x * scale + offsetX;
      shape.y = shape.y * scale + offsetY;
      shape.w *= scale;
      shape.h *= scale;
      if ([shape.x, shape.y, shape.w, shape.h, shape.fontSize ?? 0].some(value => !Number.isFinite(value) || Math.abs(value) > 5000)) {
        throw new Error("La forme SVG dépasse les dimensions prises en charge.");
      }
      shapes.push(shape);
    }
    if (!shapes.length) throw new Error("Le fichier SVG ne contient aucune forme éditable.");
    return shapes;
  }

  function writeCsv(header, rows) {
    const quote = value => {
      const cell = String(value);
      const escaped = formula.test(cell) || cell.startsWith("'") ? "'" + cell : cell;
      return '"' + escaped.replaceAll('"', '""') + '"';
    };
    return "\uFEFF" + [header, ...rows].map(row => row.map(quote).join(";")).join("\r\n") + "\r\n";
  }

  function readCsv(raw, header) {
    const content = raw.replace(/^\uFEFF/, "");
    const firstLine = content.split(/\r?\n/, 1)[0];
    const separator = firstLine.includes(";") ? ";" : ",";
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    let closed = false;

    function endCell() {
      if (cell.startsWith("'") && (cell.startsWith("''") || formula.test(cell.slice(1)))) cell = cell.slice(1);
      row.push(cell);
      cell = "";
      closed = false;
    }

    for (let index = 0; index < content.length; index++) {
      const character = content[index];
      if (quoted) {
        if (character !== '"') cell += character;
        else if (content[index + 1] === '"') { cell += '"'; index++; }
        else { quoted = false; closed = true; }
      } else if (character === separator) {
        endCell();
      } else if (character === "\r" || character === "\n") {
        endCell();
        if (row.length > 1 || row[0] !== "") rows.push(row);
        row = [];
        if (character === "\r" && content[index + 1] === "\n") index++;
      } else if (closed || (character === '"' && cell)) {
        throw new Error("Guillémets CSV mal placés.");
      } else if (character === '"') {
        quoted = true;
      } else {
        cell += character;
      }
    }
    if (quoted) throw new Error("Une cellule CSV contient des guillemets non fermés.");
    if (row.length || cell || closed) { endCell(); rows.push(row); }
    const actual = rows.shift();
    if (!actual || actual.length !== header.length || header.some((name, index) => actual[index].trim() !== name)) {
      throw new Error(`Colonnes attendues : ${header.join(" ; ")}.`);
    }
    if (rows.some(cells => cells.length !== header.length)) throw new Error("Une ligne CSV contient un nombre de colonnes incorrect.");
    return rows;
  }
  const fields = [
    ["x", "Position X", "number"], ["y", "Position Y", "number"],
    ["w", "Largeur", "number"], ["h", "Hauteur", "number"],
    ["fill", "Remplissage", "paint"], ["stroke", "Contour", "paint"],
    ["strokeWidth", "Épaisseur du contour", "number"], ["fontSize", "Taille du texte", "number", "text"],
    ["text", "Texte", "text", "text"], ["d", "Tracé SVG", "text", "path"],
  ];

  function element(tag, content, className) {
    const result = document.createElement(tag);
    if (content) result.textContent = content;
    if (className) result.className = className;
    return result;
  }

  function svg(tag, attrs) {
    const result = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) result.setAttribute(key, value);
    return result;
  }

  async function send(path, method, body) {
    const response = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || error.message || `Erreur HTTP ${response.status}`);
    }
    return response.json();
  }

  window.openEditor = (state, onSaved) => {
    document.querySelector(".gaia-editor")?.close();
    let project = structuredClone(state.project);
    project.shapes ??= [];
    project.instances ??= [];
    project.variables ??= [];
    let viewId = "";
    const activeView = () => (project.views ?? []).find(view => view.id === viewId);
    const currentShapes = () => activeView()?.shapes ?? project.shapes;
    let points = state.points ?? {};
    function variableNames() {
      const variables = [...project.variables, ...Object.keys(points)];
      if (Array.isArray(state.variables)) variables.push(...state.variables);
      return [...new Set(variables.map(variableName).filter(name => typeof name === "string" && name))].sort();
    }
    const undoStack = [];
    const redoStack = [];
    let selectedId;
    let dirty = false;
    let pending = false;
    let live = false;
    let connected = false;
    let projectRevision = state?.project_revision ?? 0;
    let zoom = 0;
    let timer;
    let previewSession;

    const dialog = element("dialog", "", "gaia-editor");
    dialog.setAttribute("aria-label", "Éditeur du synoptique");
    const heading = element("header", "", "gaia-ed-header");
    const identity = element("div", "", "gaia-ed-brand");
    identity.append(element("span", "G", "gaia-ed-mark"), element("h2", "Gaia SCADA"), element("span", "Atelier de synoptiques", "gaia-ed-product"));
    heading.append(identity);
    const tools = element("div", "", "gaia-ed-tools");
    const layout = element("div", "", "gaia-ed-layout");
    const browser = element("aside", "", "gaia-ed-browser");
    const tree = element("div", "", "gaia-ed-tree");
    const tagPanel = element("section", "", "gaia-ed-tags");
    const tagSearch = element("input");
    tagSearch.type = "search";
    tagSearch.placeholder = "Rechercher une variable";
    tagSearch.setAttribute("aria-label", "Rechercher une variable");
    tagSearch.addEventListener("input", renderTags);
    const tags = element("div", "", "gaia-ed-tag-list");
    tagPanel.append(element("h3", "Variables du procédé"), tagSearch, tags);
    browser.append(element("h3", "Explorateur du projet"), tree, tagPanel);
    const center = element("main", "", "gaia-ed-center");
    const tabs = element("div", "", "gaia-ed-viewbar");
    const stage = element("div", "", "gaia-ed-stage");
    const sheet = element("div", "", "gaia-ed-sheet");
    const ruler = element("div", "", "gaia-ed-ruler");
    ruler.setAttribute("aria-hidden", "true");
    for (let position = 0; position < dimensions.width; position += 80) {
      ruler.append(element("span", String(position)));
    }
    const verticalRuler = element("div", "", "gaia-ed-ruler-y");
    verticalRuler.setAttribute("aria-hidden", "true");
    for (let position = 0; position < dimensions.height; position += 60) {
      verticalRuler.append(element("span", String(position)));
    }
    const zoomReadout = element("span", "Ajusté", "gaia-ed-zoom-value");
    const view = element("div", "", "gaia-ed-zoom");
    const statusLive = element("span", "Édition", "gaia-ed-live-status");
    const drawing = svg("svg", {
      viewBox: `0 0 ${dimensions.width} ${dimensions.height}`,
      class: "gaia-ed-canvas",
      "aria-label": "Zone de dessin",
    });
    const inspector = element("aside", "", "gaia-ed-inspector");
    const right = element("div", "", "gaia-ed-right");
    const library = element("section", "", "gaia-ed-library");
    right.append(inspector, library);
    sheet.append(ruler, verticalRuler, drawing);
    stage.append(sheet);
    view.append(statusLive);
    center.append(tabs, stage, view);
    const footer = element("footer", "", "gaia-ed-footer");
    const status = element("p");
    status.setAttribute("role", "status");
    footer.append(status);

    function button(label, action, parent = tools) {
      const control = element("button", label);
      control.type = "button";
      control.addEventListener("click", action);
      parent.append(control);
      return control;
    }

    function inform(message) {
      status.textContent = message;
    }

    function refreshStatus() {
      statusLive.textContent = live ? (connected ? "Temps réel" : "Dernières données connues") : "Édition";
      statusLive.classList.toggle("is-live", live && connected);
    }

    async function livePoll(session) {
      try {
        const response = await fetch("/api/state?compact=true", { cache: "no-store", signal: session.signal });
        if (!response.ok) throw new Error("Signal indisponible");
        const update = await response.json();
        if (session.signal.aborted) return;
        points = update.points ?? {};
        connected = true;
        renderDrawing();
        renderTags();
      } catch {
        if (session.signal.aborted) return;
        connected = false;
      }
      refreshStatus();
      timer = setTimeout(() => livePoll(session), 1500);
    }

    function updateZoom(value) {
      zoom = value ? Math.max(50, Math.min(200, value)) : 0;
      sheet.style.setProperty("--sheet-width", zoom ? `${(dimensions.width + 24) * zoom / 100}px` : "min(100%, 984px)");
      zoomReadout.textContent = zoom ? `${zoom} %` : "Ajusté";
    }

    function snapshot() {
      undoStack.push(structuredClone(project));
      if (undoStack.length > 60) undoStack.shift();
      redoStack.length = 0;
      dirty = true;
    }

    function restore(source, destination) {
      if (!source.length) return;
      destination.push(project);
      project = source.pop();
      dirty = true;
      render();
    }

    function selected() {
      return currentShapes().find(shape => shape.id === selectedId);
    }

    function groupFor(shape) {
      return shape?.symbolId ? currentShapes().filter(item => item.symbolId === shape.symbolId) : shape ? [shape] : [];
    }

    function selectShape(id) {
      const shape = currentShapes().find(item => item.id === id);
      const group = groupFor(shape);
      selectedId = (group.find(item => item.symbolSignal === true) ?? group[0])?.id;
    }

    function labelFor(shape) {
      return Object.hasOwn(equipment, shape.symbol) ? shape.symbol : labels[shape.type] ?? shape.type;
    }

    function listedShapes() {
      const groups = new Set();
      return currentShapes().filter(shape => {
        if (!shape.symbolId) return true;
        if (groups.has(shape.symbolId)) return false;
        groups.add(shape.symbolId);
        return true;
      });
    }

    function preview(shape) {
      const x = numeric(shape.x, 0);
      const y = numeric(shape.y, 0);
      const w = numeric(shape.w, 100);
      const h = numeric(shape.h, 55);
      const bound = live && shape.binding ? points[shape.binding]?.value : undefined;
      const attrs = {
        fill: bound === false && shape.type !== "text" && shape.fill !== "none" ? "#75837b"
          : shape.fill === "none" || validColor(shape.fill) ? shape.fill : "#24656a",
        stroke: shape.stroke === "none" || validColor(shape.stroke) ? shape.stroke : "#64c7c2",
        "stroke-width": numeric(shape.strokeWidth, shape.type === "line" ? 4 : shape.type === "text" ? 0 : 2),
      };
      switch (shape.type) {
        case "rect": return svg("rect", { ...attrs, x, y, width: Math.max(0, w), height: Math.max(0, h) });
        case "ellipse": return svg("ellipse", { ...attrs, cx: x+w/2, cy: y+h/2, rx: Math.abs(w/2), ry: Math.abs(h/2) });
        case "line": return svg("line", { ...attrs, x1: x, y1: y, x2: x+w, y2: y+h });
        case "path": return svg("path", { ...attrs, d: safePath(shape.d) ? shape.d : "", transform: `translate(${x} ${y}) scale(${numeric(shape.pathScale, 1)})` });
        case "text": {
          const imported = shape.textBaseline === "alphabetic";
          const node = svg("text", { ...attrs, x, y: imported ? y : y+h/2, "dominant-baseline": imported ? "alphabetic" : "middle", "font-family": "sans-serif", "font-size": numeric(shape.fontSize, 20) });
          node.textContent = bound ?? shape.text ?? "";
          return node;
        }
        default: return null;
      }
    }

    function localPoint(event) {
      return new DOMPoint(event.clientX, event.clientY).matrixTransform(drawing.getScreenCTM().inverse());
    }

    let drag;
    drawing.addEventListener("pointerdown", event => {
      if (event.button !== 0 || live) return;
      const resize = event.target.hasAttribute("data-resize");
      if (!resize) selectShape(event.target.closest("[data-forme]")?.getAttribute("data-forme"));
      const shape = selected();
      if (shape) {
        const origin = localPoint(event);
        drag = { origin, resize, members: groupFor(shape).map(item => [item, numeric(item.x, 0), numeric(item.y, 0)]),
          w: numeric(shape.w, 100), h: numeric(shape.h, 55), moved: false };
        drawing.setPointerCapture(event.pointerId);
      }
      render();
    });
    drawing.addEventListener("pointermove", event => {
      if (!drag) return;
      const point = localPoint(event);
      if (!drag.moved && Math.hypot(point.x - drag.origin.x, point.y - drag.origin.y) < 3) return;
      if (!drag.moved) {
        snapshot();
        drag.moved = true;
      }
      const shape = selected();
      const dx = point.x - drag.origin.x;
      const dy = point.y - drag.origin.y;
      if (drag.resize) {
        shape.w = Math.round(shape.type === "line" ? drag.w + dx : Math.max(1, drag.w + dx));
        shape.h = Math.round(shape.type === "line" ? drag.h + dy : Math.max(1, drag.h + dy));
      } else {
        for (const [item, x, y] of drag.members) {
          item.x = Math.round(x + dx);
          item.y = Math.round(y + dy);
        }
      }
      renderDrawing();
    });
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      drawing.addEventListener(type, () => {
        drag = undefined;
        renderInspector();
      });
    }

    function renderDrawing() {
      drawing.replaceChildren();
      const selectedShapes = new Set(live ? [] : groupFor(selected()));
      const selection = [];
      for (const shape of currentShapes()) {
        const node = preview(shape);
        if (!node) continue;
        node.dataset.forme = shape.id;
        drawing.append(node);
        if (selectedShapes.has(shape)) {
          const { x, y, width, height } = node.getBBox();
          const scale = shape.type === "path" ? numeric(shape.pathScale, 1) : 1;
          const px = shape.type === "path" ? numeric(shape.x, 0) : 0;
          const py = shape.type === "path" ? numeric(shape.y, 0) : 0;
          const stroke = Math.abs(numeric(shape.strokeWidth, 2) * scale) / 2;
          selection.push([px + x * scale - stroke, py + y * scale - stroke, px + (x + width) * scale + stroke, py + (y + height) * scale + stroke]);
        }
      }
      if (selection.length) {
        const minX = Math.min(...selection.map(box => box[0])) - 4;
        const minY = Math.min(...selection.map(box => box[1])) - 4;
        const maxX = Math.max(...selection.map(box => box[2])) + 4;
        const maxY = Math.max(...selection.map(box => box[3])) + 4;
        drawing.append(svg("rect", { x: minX, y: minY, width: maxX - minX, height: maxY - minY, class: "gaia-ed-selected" }));
        const shape = selected();
        if (!shape.symbolId && ["line", "rect", "ellipse"].includes(shape.type)) {
          const x = numeric(shape.x, 0) + numeric(shape.w, 100);
          const y = numeric(shape.y, 0) + numeric(shape.h, 55);
          drawing.append(svg("rect", { x: x - 5, y: y - 5, width: 10, height: 10, "data-resize": "", class: "gaia-ed-handle" }));
        }
      }
    }

    function labeledControl(parent, label, control) {
      const wrapper = element("label");
      wrapper.append(document.createTextNode(label), control);
      parent.append(wrapper);
    }

    function variableSelect(parent, label, value, update) {
      const select = element("select");
      const options = [...new Set([value, ...variableNames()].filter(Boolean))];
      for (const name of ["", ...options]) {
        const option = element("option", name || "Aucune variable");
        option.value = name;
        select.append(option);
      }
      select.value = value || "";
      select.addEventListener("change", () => {
        snapshot();
        update(select.value);
      });
      labeledControl(parent, label, select);
    }

    function renderInspector() {
      inspector.replaceChildren(element("h3", "Propriétés"));
      if (live) {
        inspector.append(element("p", "Revenez en mode édition pour modifier le synoptique.", "gaia-ed-empty"));
        return;
      }
      const shapeSelect = element("select");
      const placeholder = element("option", "Sélectionner une forme");
      placeholder.value = "";
      shapeSelect.append(placeholder);
      for (const shape of listedShapes()) {
        const option = element("option", `${labelFor(shape)} · ${shape.symbolId ? shape.symbolId.slice(-6) : shape.text || shape.id.slice(-6)}`);
        option.value = shape.id;
        shapeSelect.append(option);
      }
      shapeSelect.value = groupFor(selected())[0]?.id ?? "";
      shapeSelect.addEventListener("change", () => {
        selectShape(shapeSelect.value);
        render();
      });
      labeledControl(inspector, "Calque", shapeSelect);
      const shape = selected();
      if (shape) {
        const group = groupFor(shape);
        if (shape.symbolId) inspector.append(element("h4", labelFor(shape)));
        const properties = element("div", "", "gaia-ed-fields");
        for (const [key, label, type, requiredType] of fields) {
          if (requiredType && requiredType !== shape.type) continue;
          if (shape.symbolId && !["x", "y"].includes(key)) continue;
          const input = element("input");
          input.type = type === "paint" ? "text" : type;
          input.value = shape[key] ?? ({ fill: "#24656a", stroke: "#64c7c2", strokeWidth: shape.type === "line" ? 4 : shape.type === "text" ? 0 : 2, fontSize: 20 }[key] ?? "");
          if (type === "number") {
            input.required = true;
            input.step = "any";
            const positiveSize = (key === "w" || key === "h") && shape.type !== "line";
            input.min = positiveSize || key === "fontSize" || key === "strokeWidth" ? "0" : "-5000";
            input.max = "5000";
          }
          input.maxLength = key === "d" ? 2000 : 200;
          input.addEventListener("change", () => {
            if (!input.reportValidity()) return;
            if (key === "d" && !safePath(input.value)) {
              inform("Le tracé SVG contient des caractères non pris en charge.");
              return;
            }
            if (type === "paint" && input.value !== "none" && !validColor(input.value)) {
              inform("Saisissez une couleur #RRGGBB ou none.");
              return;
            }
            snapshot();
            if (key === "x" || key === "y") {
              const delta = input.valueAsNumber - numeric(shape[key], 0);
              for (const member of group) member[key] = numeric(member[key], 0) + delta;
            } else shape[key] = type === "number" ? input.valueAsNumber : input.value;
            renderDrawing();
          });
          labeledControl(properties, label, input);
        }
        inspector.append(properties);
        if (!shape.symbolId || shape.symbolSignal) {
          variableSelect(inspector, "Variable liée", shape.binding, value => { shape.binding = value; renderTags(); });
        }
        const actions = element("div", "", "gaia-ed-actions");
        button("Dupliquer", () => {
          snapshot();
          const symbolId = shape.symbolId ? shapeId() : undefined;
          const copies = group.map(member => ({
            ...structuredClone(member), id: shapeId(), symbolId, x: numeric(member.x, 0) + 16, y: numeric(member.y, 0) + 16,
          }));
          currentShapes().push(...copies);
          selectShape(copies[0].id);
          render();
        }, actions);
        button("Supprimer", () => {
          snapshot();
          const shapes = currentShapes();
          for (const member of group) shapes.splice(shapes.indexOf(member), 1);
          selectedId = undefined;
          render();
        }, actions);
        inspector.append(actions);
      } else {
        inspector.append(element("p", "Sélectionnez un objet du synoptique ou ajoutez un élément depuis la bibliothèque.", "gaia-ed-empty"));
      }

      inspector.append(element("h3", "Instances"));
      for (const instance of project.instances) {
        const group = element("details");
        group.append(element("summary", `${instance.id} · ${instance.type}`));
        for (const [field, value] of Object.entries(instance.bindings ?? {})) {
          variableSelect(group, field, value, name => { instance.bindings[field] = name; });
        }
        inspector.append(group);
      }
    }

    function render() {
      if (!activeView()) viewId = "";
      renderDrawing();
      renderInspector();
      renderTree();
      renderTags();
      renderViews();
    }

    function switchView(id) {
      viewId = id;
      selectedId = undefined;
      render();
    }

    function renderViews() {
      tabs.replaceChildren();
      for (const view of [{ id: "", name: "Vue principale" }, ...(project.views ?? [])]) {
        const control = button(view.name, () => switchView(view.id), tabs);
        control.setAttribute("aria-pressed", String(view.id === viewId));
      }
      if (live) return;
      button("+ Vue", () => {
        const viewName = window.prompt("Nom de la nouvelle vue", "Vue procédé")?.trim();
        if (!viewName) return;
        if (viewName.length > 80) { inform("Le nom de la vue est limité à 80 caractères."); return; }
        snapshot();
        const view = { id: shapeId(), name: viewName, shapes: [] };
        (project.views ??= []).push(view);
        switchView(view.id);
      }, tabs);
      if (viewId) {
        button("Renommer", () => {
          const view = activeView();
          const name = window.prompt("Nom de la vue", view.name)?.trim();
          if (!name || name === view.name) return;
          if (name.length > 80) { inform("Le nom de la vue est limité à 80 caractères."); return; }
          snapshot();
          view.name = name;
          render();
        }, tabs);
        button("Supprimer la vue", () => {
          if (!window.confirm(`Supprimer la vue « ${activeView().name} » ?`)) return;
          snapshot();
          project.views = project.views.filter(view => view.id !== viewId);
          switchView("");
        }, tabs);
      }
    }

    function renderTree() {
      tree.replaceChildren();
      const root = element("div", activeView()?.name ?? "Vue principale", "gaia-ed-tree-root");
      root.prepend(element("span", "▾", "gaia-ed-glyph"));
      tree.append(root);
      const items = listedShapes();
      if (!items.length) tree.append(element("p", "Aucun objet dessiné", "gaia-ed-empty"));
      for (const [index, shape] of items.entries()) {
        const name = shape.symbolId ? labelFor(shape) : shape.text || labelFor(shape);
        const row = button("", () => { selectShape(shape.id); render(); }, tree);
        row.append(element("span", symbols[shape.symbol || shape.type] ?? "▫", "gaia-ed-glyph"),
          element("span", name), element("small", String(index + 1)));
        row.className = "gaia-ed-tree-item";
        row.disabled = live;
        row.setAttribute("aria-pressed", String(groupFor(selected()).includes(shape)));
      }
    }

    function renderTags() {
      const query = tagSearch.value.trim().toLocaleLowerCase("fr");
      const names = variableNames().filter(name => name.toLocaleLowerCase("fr").includes(query));
      const focused = tags.contains(document.activeElement) ? document.activeElement.dataset.tag : undefined;
      tags.replaceChildren();
      if (!names.length) tags.append(element("p", "Aucune variable trouvée", "gaia-ed-empty"));
      for (const name of names) {
        const point = points[name];
        const value = point?.value;
        const formatted = typeof value === "boolean" ? value ? "Actif" : "Inactif"
          : typeof value === "number" ? value.toLocaleString("fr", { maximumFractionDigits: 2 }) : value ?? "—";
        const shape = selected();
        const bind = !live && shape && (!shape.symbolId || shape.symbolSignal);
        const row = button("", () => {
          if (!bind || shape.binding === name) return;
          snapshot();
          shape.binding = name;
          render();
        }, tags);
        row.className = "gaia-ed-tag";
        row.dataset.tag = name;
        row.title = bind ? `Lier ${name} à l’objet sélectionné` : name;
        row.setAttribute("aria-disabled", String(!bind));
        row.setAttribute("aria-pressed", String(shape?.binding === name));
        row.append(element("span", name), element("small", String(formatted)));
        if (focused === name) row.focus({ preventScroll: true });
      }
    }

    function addComponent(type, template) {
      if (live || pending) return;
      snapshot();
      const shapes = currentShapes();
      const offset = shapes.length % 10 * 14;
      const symbolId = template ? shapeId() : undefined;
      const parts = template ?? [{ type, w: 112, h: 56, text: type === "text" ? "Libellé" : "",
        d: type === "path" ? "M 0 56 L 56 0 L 112 56 Z" : undefined,
        fill: type === "text" ? "#183a43" : "#9abdb3" }];
      const objects = parts.map(({ role, ...part }) => ({
        id: shapeId(), w: 1, h: 1, fill: "#dce7e4", stroke: "#768e87", binding: "",
        ...part, x: 48 + offset + (part.x ?? 0), y: 48 + offset + (part.y ?? 0),
        ...(template ? { symbolId, symbol: type, symbolSignal: role === "signal" } : {}),
      }));
      shapes.push(...objects);
      selectShape(objects[0].id);
      render();
    }

    library.append(element("h3", "Bibliothèque"));
    for (const [category, entries] of [["Équipements", { Pompe: equipment.Pompe, Vanne: equipment.Vanne, Cuve: equipment.Cuve, Conduite: equipment.Conduite }],
      ["Instrumentation", { Mesure: equipment.Mesure, Voyant: equipment.Voyant }], ["Dessin", labels]]) {
      library.append(element("h4", category));
      const grid = element("div", "", "gaia-ed-library-grid");
      for (const [type, entry] of Object.entries(entries)) {
        const template = Array.isArray(entry) ? entry : null;
        const control = button("", () => addComponent(type, template), grid);
        control.append(element("span", symbols[type], "gaia-ed-symbol"), element("span", template ? type : entry));
      }
      library.append(grid);
    }

    const previewButton = button("Aperçu en direct", () => {
      live = !live;
      previewButton.setAttribute("aria-pressed", String(live));
      previewButton.textContent = live ? "Revenir à l’édition" : "Aperçu en direct";
      clearTimeout(timer);
      previewSession?.abort();
      previewSession = new AbortController();
      if (live) livePoll(previewSession);
      else refreshStatus();
      render();
    });
    previewButton.setAttribute("aria-pressed", "false");
    button("−", () => updateZoom((zoom || 100) - 25), view).setAttribute("aria-label", "Réduire le zoom");
    view.append(zoomReadout);
    button("+", () => updateZoom((zoom || 100) + 25), view).setAttribute("aria-label", "Agrandir le zoom");
    button("Ajuster", () => updateZoom(0), view);
    button("Annuler", () => restore(undoStack, redoStack));
    button("Rétablir", () => restore(redoStack, undoStack));

    const fileInput = element("input");
    fileInput.type = "file";
    fileInput.accept = ".json,application/json";
    fileInput.hidden = true;
    fileInput.addEventListener("change", async () => {
      const file = fileInput.files[0];
      fileInput.value = "";
      if (!file) return;
      if (file.size > 2_000_000) {
        inform("Le fichier dépasse 2 Mo.");
        return;
      }
      try {
        const candidate = JSON.parse(await file.text());
        if (!isRecord(candidate) || !Array.isArray(candidate.shapes) || !Array.isArray(candidate.instances) ||
          !Array.isArray(candidate.variables)) {
          throw new Error("Le projet doit contenir les collections shapes, instances et variables.");
        }
        if (candidate.shapes.some(shape => !isRecord(shape) || typeof shape.id !== "string" ||
          !Object.hasOwn(labels, shape.type) || (shape.type === "path" && !safePath(shape.d))) ||
          new Set(candidate.shapes.map(shape => shape.id)).size !== candidate.shapes.length) {
          throw new Error("Le fichier contient une forme invalide ou un identifiant en double.");
        }
        if (candidate.instances.some(instance => !isRecord(instance) || typeof instance.id !== "string" ||
          !isRecord(instance.bindings) || Object.values(instance.bindings).some(value => typeof value !== "string"))) {
          throw new Error("Le fichier contient une instance ou une liaison invalide.");
        }
        snapshot();
        project = candidate;
        selectedId = undefined;
        render();
        inform("Projet importé dans l’éditeur.");
      } catch (error) {
        inform(error.message);
      }
    });
    button("Importer JSON", () => fileInput.click());
    tools.append(fileInput);

    const svgInput = element("input");
    svgInput.type = "file";
    svgInput.accept = ".svg,image/svg+xml";
    svgInput.hidden = true;
    svgInput.addEventListener("change", async () => {
      const file = svgInput.files[0];
      svgInput.value = "";
      if (!file || pending) return;
      if (file.size > 500_000) { inform("Le fichier SVG dépasse 500 Ko."); return; }
      try {
        const shapes = readSvg(await file.text());
        if (pending || !dialog.open) return;
        snapshot();
        currentShapes().push(...shapes);
        selectedId = shapes[0].id;
        render();
        inform(`${shapes.length} forme(s) SVG importée(s).`);
      } catch (error) {
        inform(error.message);
      }
    });
    tools.append(svgInput);
    button("Importer SVG", () => svgInput.click());

    function download(filename, content, type) {
      const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
      const link = element("a");
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    button("Exporter JSON", () => download("gaia-scada-projet.json", JSON.stringify(project, null, 2), "application/json"));

    function importBindings(candidate, rows) {
      const instances = new Map(candidate.instances.map(instance => [instance.id, instance]));
      const knownVariables = new Set(variableNames());
      const seen = new Set();
      for (const [id, field, name] of rows) {
        const instance = instances.get(id);
        const pair = JSON.stringify([id, field]);
        if (!instance || !Object.hasOwn(instance.bindings ?? {}, field)) throw new Error(`Champ inconnu : ${id} / ${field}.`);
        if (seen.has(pair)) throw new Error(`Champ en double : ${id} / ${field}.`);
        if (name && !knownVariables.has(name) && name !== instance.bindings[field]) throw new Error(`Variable inconnue : ${name}.`);
        seen.add(pair);
        instance.bindings[field] = name;
      }
    }

    function importVariables(candidate, rows) {
      const variables = new Map(candidate.variables.map(variable => [variableName(variable), variable]));
      const seen = new Set();
      for (const [name, serialized] of rows) {
        if (!name.trim() || seen.has(name)) throw new Error(`Nom de variable vide ou en double : ${name}.`);
        let variable = name;
        if (serialized) {
          try { variable = JSON.parse(serialized); }
          catch { throw new Error(`Définition JSON invalide : ${name}.`); }
        }
        if (typeof variable !== "string" && !isRecord(variable) || variableName(variable) !== name) {
          throw new Error(`La définition doit correspondre au nom ${name}.`);
        }
        seen.add(name);
        variables.set(name, variable);
      }
      candidate.variables = [...variables.values()];
    }

    const tableTools = element("details", "", "gaia-ed-tables");
    tableTools.append(element("summary", "Tables CSV et Excel"));
    const tableActions = element("div", "", "gaia-ed-actions");
    tableTools.append(tableActions);
    tools.append(tableTools);

    function csvActions(label, filename, header, importRows, exportRows) {
      const input = element("input");
      input.type = "file";
      input.accept = ".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
      input.hidden = true;
      input.addEventListener("change", async () => {
        const file = input.files[0];
        input.value = "";
        if (!file || pending) return;
        if (file.size > 2_000_000) { inform("Le fichier dépasse 2 Mo."); return; }
        try {
          const rows = /\.xlsx$/i.test(file.name) ? await window.gaiaWorkbook.readSheet(file, header) : readCsv(await file.text(), header);
          if (pending || !dialog.open) return;
          const candidate = structuredClone(project);
          importRows(candidate, rows);
          if (rows.length) {
            snapshot();
            project = candidate;
            render();
          }
          inform(`${rows.length} ligne(s) importée(s).`);
        } catch (error) {
          inform(error.message);
        }
      });
      tableActions.append(input);
      button(`Importer ${label}`, () => input.click(), tableActions);
      button(`Exporter ${label} en CSV`, () => download(filename, writeCsv(header, exportRows()), "text/csv;charset=utf-8"), tableActions);
      button(`Exporter ${label} en Excel`, () => download(filename.replace(/\.csv$/, ".xlsx"), window.gaiaWorkbook.makeSheet(header, exportRows())), tableActions);
    }

    csvActions("les liaisons", "gaia-liaisons.csv", bindingHeader, importBindings, () =>
      project.instances.flatMap(instance => Object.entries(instance.bindings ?? {}).map(([field, name]) => [instance.id, field, name])));
    csvActions("les variables", "gaia-variables.csv", variableHeader, importVariables, () =>
      project.variables.filter(variable => typeof variableName(variable) === "string").map(variable => [variableName(variable), JSON.stringify(variable)]));

    async function save(hot) {
      if (pending) return;
      pending = true;
      const savedProject = structuredClone(project);
      [...dialog.querySelectorAll("button, input, select")].forEach(control => { control.disabled = true; });
      drawing.style.pointerEvents = "none";
      try {
        const saved = await send("/api/project", "PUT", { project:savedProject, expected_revision:projectRevision });
        projectRevision = saved.project_revision;
        dirty = false;
        if (hot) await send("/api/versions", "POST", { mode: "hot", expected_revision:projectRevision });
        inform(hot ? "Version activée." : "Brouillon enregistré.");
        await onSaved?.();
      } catch (error) {
        inform(error.message);
      } finally {
        pending = false;
        [...dialog.querySelectorAll("button, input, select")].forEach(control => { control.disabled = false; });
        drawing.style.pointerEvents = "";
      }
    }

    function close() {
      if (pending) return;
      if (!dirty || window.confirm("Fermer l’éditeur sans enregistrer les modifications ?")) dialog.close();
    }

    button("Fermer", close, heading);
    button("Enregistrer le brouillon", () => save(false), footer);
    button("Activer la version", () => save(true), footer).classList.add("gaia-ed-primary");
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      close();
    });
    dialog.addEventListener("close", () => {
      clearTimeout(timer);
      previewSession?.abort();
      previewSession = undefined;
      dialog.remove();
    });
    layout.append(browser, center, right);
    dialog.append(heading, tools, layout, footer);
    document.body.append(dialog);
    render();
    dialog.showModal();
  };
})();
