/* Obsidian web view — vanilla JS, no build step. Uses marked + DOMPurify (globals). */
(() => {
    "use strict";

    const $ = (sel) => document.querySelector(sel);
    const el = (tag, attrs = {}, ...children) => {
        const node = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs)) {
            if (v === undefined || v === null || v === false) continue;
            if (k === "class") node.className = v;
            else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
            else node.setAttribute(k, v === true ? "" : v);
        }
        for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c);
        return node;
    };

    const state = {
        info: null,
        notes: [], // [{path, mtime, writable}]
        byPath: new Map(), // lower path (no .md) -> path
        byName: new Map(), // lower basename (no .md) -> [paths]
        current: null, // {path, content, mtime, writable, backlinks, deepLink}
        editing: false,
        openFolders: new Set(JSON.parse(localStorage.getItem("openFolders") || "[]")),
    };

    // ---------- API ----------
    async function api(method, url, body) {
        const res = await fetch(url, {
            method,
            credentials: "same-origin",
            headers: { "X-Obsidian-Web": "1", ...(body ? { "Content-Type": "application/json" } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        if (res.status === 401) {
            location.reload();
            throw new Error("Utloggad");
        }
        let data = null;
        try {
            data = await res.json();
        } catch {
            /* ignore */
        }
        if (!res.ok) {
            const err = new Error((data && data.error) || `HTTP ${res.status}`);
            err.status = res.status;
            err.data = data;
            throw err;
        }
        return data;
    }

    // ---------- Helpers ----------
    const stripMd = (p) => p.replace(/\.md$/i, "");
    const baseName = (p) => stripMd(p).split("/").pop();
    const folderOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
    const noteHref = (p) => "#/n/" + encodeURIComponent(p);

    function toast(msg, isError = false, ms = 2600) {
        const t = $("#toast");
        t.textContent = msg;
        t.classList.toggle("error", isError);
        t.classList.remove("hidden");
        clearTimeout(toast._t);
        toast._t = setTimeout(() => t.classList.add("hidden"), ms);
    }

    function relTime(ms) {
        if (!ms) return "";
        const diff = (Date.now() - ms) / 1000;
        if (diff < 60) return "nyss";
        if (diff < 3600) return `${Math.floor(diff / 60)} min`;
        if (diff < 86400) return `${Math.floor(diff / 3600)} h`;
        if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} d`;
        return new Date(ms).toLocaleDateString("sv-SE");
    }

    function indexNotes() {
        state.byPath.clear();
        state.byName.clear();
        for (const n of state.notes) {
            state.byPath.set(stripMd(n.path).toLowerCase(), n.path);
            const name = baseName(n.path).toLowerCase();
            if (!state.byName.has(name)) state.byName.set(name, []);
            state.byName.get(name).push(n.path);
        }
    }

    /** Resolve an Obsidian link target ("Note", "Folder/Note", "Note#Heading") to a vault path, or null. */
    function resolveLink(target) {
        let t = target.split("#")[0].split("^")[0].trim();
        if (!t) return state.current ? state.current.path : null;
        t = stripMd(t).replace(/^\/+/, "").toLowerCase();
        if (state.byPath.has(t)) return state.byPath.get(t);
        // Relative to the current folder
        if (state.current) {
            const rel = (folderOf(state.current.path) + "/" + t).replace(/^\//, "").toLowerCase();
            if (state.byPath.has(rel)) return state.byPath.get(rel);
        }
        const name = t.split("/").pop();
        const cands = state.byName.get(name);
        if (cands && cands.length) {
            const suffix = cands.filter((p) => stripMd(p).toLowerCase().endsWith(t));
            return (suffix.length ? suffix : cands).sort((a, b) => a.length - b.length)[0];
        }
        return null;
    }

    function newPathFor(target) {
        let t = stripMd(target.split("#")[0].split("|")[0].trim());
        return t + ".md";
    }

    // ---------- Markdown ----------
    const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    const TAG_BODY = "[\\p{L}\\p{N}_/\\-]*[\\p{L}_/\\-][\\p{L}\\p{N}_/\\-]*";

    marked.use({
        gfm: true,
        breaks: true,
        extensions: [
            {
                name: "wikilink",
                level: "inline",
                start(src) {
                    const m = src.match(/!?\[\[/);
                    return m ? m.index : undefined;
                },
                tokenizer(src) {
                    const m = /^(!?)\[\[([^\]\n]+?)\]\]/.exec(src);
                    if (!m) return undefined;
                    const [target, alias] = m[2].split("|");
                    return { type: "wikilink", raw: m[0], embed: m[1] === "!", target: target.trim(), alias: (alias || "").trim() };
                },
                renderer(tok) {
                    const label = escapeHtml(tok.alias || tok.target.replace(/#\^?/, " › "));
                    const isNote = !/\.[a-z0-9]{2,5}$/i.test(tok.target) || /\.md$/i.test(tok.target);
                    if (tok.embed && !isNote) return `<span class="embed" title="Bilagor visas inte i webbvyn">📎 ${escapeHtml(tok.target)}</span>`;
                    const path = resolveLink(tok.target);
                    const hash = tok.target.includes("#") ? tok.target.slice(tok.target.indexOf("#") + 1) : "";
                    const cls = path ? "internal" : "internal missing";
                    const prefix = tok.embed ? "↳ " : "";
                    return `<a class="${cls}" data-target="${escapeHtml(tok.target)}" data-path="${escapeHtml(path || "")}" data-heading="${escapeHtml(hash)}" href="${path ? noteHref(path) : "#"}">${prefix}${label}</a>`;
                },
            },
            {
                name: "highlight",
                level: "inline",
                start(src) {
                    const i = src.indexOf("==");
                    return i < 0 ? undefined : i;
                },
                tokenizer(src) {
                    const m = /^==([^=\n](?:[^\n]*?[^=\n])?)==/.exec(src);
                    if (!m) return undefined;
                    return { type: "highlight", raw: m[0], tokens: this.lexer.inlineTokens(m[1]) };
                },
                renderer(tok) {
                    return `<mark>${this.parser.parseInline(tok.tokens)}</mark>`;
                },
            },
            {
                name: "tag",
                level: "inline",
                start(src) {
                    const m = new RegExp(`(?:^|\\s)#${TAG_BODY}`, "u").exec(src);
                    return m ? m.index + m[0].indexOf("#") : undefined;
                },
                tokenizer(src) {
                    const m = new RegExp(`^#(${TAG_BODY})`, "u").exec(src);
                    if (!m) return undefined;
                    return { type: "tag", raw: m[0], tag: m[1] };
                },
                renderer(tok) {
                    return `<a class="tag" href="#/tag/${encodeURIComponent(tok.tag)}">#${escapeHtml(tok.tag)}</a>`;
                },
            },
        ],
    });

    function splitFrontmatter(src) {
        const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
        if (!m) return { props: null, body: src };
        const props = [];
        let last = null;
        for (const line of m[1].split(/\r?\n/)) {
            const kv = /^([^\s:#][^:]*):\s*(.*)$/.exec(line);
            const item = /^\s*-\s+(.*)$/.exec(line);
            if (kv) {
                last = { key: kv[1].trim(), values: kv[2] ? [kv[2].replace(/^["']|["']$/g, "")] : [] };
                props.push(last);
            } else if (item && last) {
                last.values.push(item[1].replace(/^["']|["']$/g, ""));
            }
        }
        return { props, body: src.slice(m[0].length) };
    }

    function renderProps(props) {
        if (!props || !props.length) return null;
        const dl = el("dl", { class: "props" });
        for (const p of props) {
            let value = p.values.join(", ");
            if (/^\[.*\]$/.test(value)) value = value.slice(1, -1);
            const dd = el("dd");
            if (p.key === "tags" || p.key === "tag") {
                for (const t of value.split(/[,\s]+/).filter(Boolean)) {
                    const tag = t.replace(/^#/, "");
                    dd.append(el("a", { class: "tag", href: `#/tag/${encodeURIComponent(tag)}` }, "#" + tag), " ");
                }
            } else {
                dd.textContent = value;
            }
            dl.append(el("div", {}, el("dt", {}, p.key), dd));
        }
        return dl;
    }

    function renderMarkdown(src) {
        const { props, body } = splitFrontmatter(src);
        const html = DOMPurify.sanitize(marked.parse(body), { ADD_ATTR: ["data-target", "data-path", "data-heading"] });
        const view = $("#view");
        view.innerHTML = html;
        const propsEl = renderProps(props);
        if (propsEl) view.prepend(propsEl);

        // Task checkboxes: enable and remember their order for toggling.
        view.querySelectorAll('li > input[type="checkbox"]').forEach((box, i) => {
            const li = box.parentElement;
            li.classList.add("task");
            if (box.checked) li.classList.add("done");
            box.disabled = !(state.current && state.current.writable);
            box.dataset.taskIndex = String(i);
        });

        // Callouts: > [!type] Title
        view.querySelectorAll("blockquote").forEach((bq) => {
            const first = bq.firstElementChild;
            if (!first || first.tagName !== "P") return;
            const m = /^\[!(\w+)\][+-]?\s*/.exec(first.innerHTML);
            if (!m) return;
            const type = m[1].toLowerCase();
            bq.classList.add("callout", type);
            const rest = first.innerHTML.slice(m[0].length);
            const [titleHtml, ...more] = rest.split(/<br\s*\/?>\n?/);
            const title = el("div", { class: "callout-title" });
            title.innerHTML = DOMPurify.sanitize(titleHtml || type.charAt(0).toUpperCase() + type.slice(1));
            if (more.length) first.innerHTML = DOMPurify.sanitize(more.join("<br>"));
            else first.remove();
            bq.prepend(title);
        });

        // Plain markdown links to notes: [x](Folder/Note.md)
        view.querySelectorAll("a[href]").forEach((a) => {
            if (a.classList.contains("internal") || a.classList.contains("tag")) return;
            const href = a.getAttribute("href");
            if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) {
                if (/^https?:/i.test(href)) {
                    a.target = "_blank";
                    a.rel = "noopener noreferrer";
                }
                return;
            }
            let target;
            try {
                target = decodeURIComponent(href);
            } catch {
                target = href;
            }
            const path = resolveLink(target);
            a.classList.add("internal");
            if (!path) a.classList.add("missing");
            a.dataset.target = target;
            a.dataset.path = path || "";
            a.setAttribute("href", path ? noteHref(path) : "#");
        });

        // Heading ids for #heading links
        view.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((h) => {
            h.id = "h-" + h.textContent.trim().toLowerCase().replace(/\s+/g, "-");
        });
    }

    /** Flip the n-th task checkbox in the markdown source (skipping fenced code and frontmatter). */
    function toggleTaskInSource(src, n) {
        const lines = src.split("\n");
        let inFence = false;
        let count = 0;
        let start = 0;
        const fm = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(src);
        if (fm) start = fm[0].split("\n").length - 1;
        for (let i = start; i < lines.length; i++) {
            if (/^\s*(```|~~~)/.test(lines[i])) inFence = !inFence;
            if (inFence) continue;
            const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/.exec(lines[i]);
            if (!m) continue;
            if (count === n) {
                const next = m[2] === " " ? "x" : " ";
                lines[i] = m[1] + next + m[3] + lines[i].slice(m[0].length);
                return lines.join("\n");
            }
            count++;
        }
        return null;
    }

    // ---------- Sidebar ----------
    function buildTree(notes) {
        const root = { folders: new Map(), files: [] };
        for (const n of notes) {
            const parts = n.path.split("/");
            let node = root;
            for (let i = 0; i < parts.length - 1; i++) {
                if (!node.folders.has(parts[i])) node.folders.set(parts[i], { folders: new Map(), files: [] });
                node = node.folders.get(parts[i]);
            }
            node.files.push(n);
        }
        return root;
    }

    function renderTree() {
        const tree = buildTree(state.notes);
        const make = (node, prefix) => {
            const ul = el("ul", { class: "note-list" });
            const folders = [...node.folders.keys()].sort((a, b) => a.localeCompare(b, "sv"));
            for (const name of folders) {
                const full = prefix ? `${prefix}/${name}` : name;
                const li = el("li", { class: "folder" + (state.openFolders.has(full) ? " open" : ""), "data-folder": full });
                const row = el("div", { class: "item", title: full }, el("span", { class: "name" }, name));
                row.addEventListener("click", () => {
                    li.classList.toggle("open");
                    if (li.classList.contains("open")) state.openFolders.add(full);
                    else state.openFolders.delete(full);
                    localStorage.setItem("openFolders", JSON.stringify([...state.openFolders]));
                    if (li.classList.contains("open") && !li.querySelector(".children")) {
                        li.append(el("div", { class: "children" }, make(node.folders.get(name), full)));
                    }
                });
                li.append(row);
                if (state.openFolders.has(full)) li.append(el("div", { class: "children" }, make(node.folders.get(name), full)));
                ul.append(li);
            }
            const files = node.files.slice().sort((a, b) => baseName(a.path).localeCompare(baseName(b.path), "sv"));
            for (const f of files) {
                ul.append(
                    el("li", { class: "file" },
                        el("a", { class: "item" + (state.current && state.current.path === f.path ? " active" : ""), href: noteHref(f.path), title: f.path, "data-path": f.path },
                            el("span", { class: "name" }, baseName(f.path)))),
                );
            }
            return ul;
        };
        $("#tree").replaceChildren(make(tree, ""));
        $("#note-count").textContent = `(${state.notes.length})`;
    }

    function renderRecent() {
        const recent = state.notes.slice().sort((a, b) => b.mtime - a.mtime).slice(0, 8);
        $("#recent").replaceChildren(
            ...recent.map((n) =>
                el("li", {},
                    el("a", { class: "item" + (state.current && state.current.path === n.path ? " active" : ""), href: noteHref(n.path), title: n.path, "data-path": n.path },
                        el("span", { class: "name" }, baseName(n.path)),
                        el("span", { class: "sub" }, relTime(n.mtime)))),
            ),
        );
    }

    function markActive() {
        document.querySelectorAll("#sidebar a.item").forEach((a) => a.classList.toggle("active", !!state.current && a.dataset.path === state.current.path));
    }

    function revealInTree(path) {
        const parts = path.split("/").slice(0, -1);
        let changed = false;
        for (let i = 1; i <= parts.length; i++) {
            const f = parts.slice(0, i).join("/");
            if (!state.openFolders.has(f)) {
                state.openFolders.add(f);
                changed = true;
            }
        }
        if (changed) {
            localStorage.setItem("openFolders", JSON.stringify([...state.openFolders]));
            renderTree();
        }
    }

    async function loadNotes() {
        const data = await api("GET", "/web/api/notes");
        state.notes = data.notes;
        indexNotes();
        renderTree();
        renderRecent();
        const idx = data.index;
        $("#index-state").textContent = idx.state === "ready" ? `${idx.notes} anteckningar` : idx.state === "building" ? "Indexerar…" : "Index-fel";
        return data;
    }

    async function loadTags() {
        const { tags } = await api("GET", "/web/api/tags");
        $("#tags").replaceChildren(
            ...tags.slice(0, 150).map((t) => el("a", { class: "tag", href: `#/tag/${encodeURIComponent(t.tag)}`, title: `${t.count} anteckningar` }, `#${t.tag}`)),
        );
    }

    // ---------- Search ----------
    function showResults(nodes) {
        const box = $("#search-results");
        box.replaceChildren(...nodes);
        box.classList.remove("hidden");
        $("#tree-wrap").classList.add("hidden");
    }
    function hideResults() {
        $("#search-results").classList.add("hidden");
        $("#tree-wrap").classList.remove("hidden");
    }

    function highlight(text, q) {
        const span = el("span");
        if (!q) {
            span.textContent = text;
            return span;
        }
        const lower = text.toLowerCase();
        const ql = q.toLowerCase();
        let i = 0;
        for (;;) {
            const j = lower.indexOf(ql, i);
            if (j < 0) break;
            span.append(text.slice(i, j), el("mark", {}, text.slice(j, j + q.length)));
            i = j + q.length;
        }
        span.append(text.slice(i));
        return span;
    }

    function hitNode(path, q, snippet) {
        return el("div", { class: "hit", onclick: () => go(path) },
            el("div", { class: "title" }, highlight(baseName(path), q)),
            el("div", { class: "path" }, folderOf(path) || "/"),
            snippet ? el("div", { class: "snip" }, highlight(snippet, q)) : null);
    }

    function quickFilter(q) {
        if (!q) return hideResults();
        if (q.startsWith("#")) return showResults([el("div", { class: "results-head" }, "Tryck Enter för att söka på taggen")]);
        const ql = q.toLowerCase();
        const hits = state.notes
            .filter((n) => n.path.toLowerCase().includes(ql))
            .sort((a, b) => Number(baseName(b.path).toLowerCase().startsWith(ql)) - Number(baseName(a.path).toLowerCase().startsWith(ql)) || b.mtime - a.mtime)
            .slice(0, 60);
        showResults([el("div", { class: "results-head" }, `${hits.length} namnträffar · Enter för fulltext`), ...hits.map((h) => hitNode(h.path, q))]);
    }

    async function fullSearch(q) {
        if (!q) return hideResults();
        showResults([el("div", { class: "results-head" }, "Söker…")]);
        const isTag = q.startsWith("#");
        const url = isTag ? `/web/api/search?tag=${encodeURIComponent(q.slice(1))}` : `/web/api/search?q=${encodeURIComponent(q)}`;
        try {
            const { hits, total } = await api("GET", url);
            showResults([
                el("div", { class: "results-head" }, `${total} träffar${total > hits.length ? ` (visar ${hits.length})` : ""}`),
                ...hits.map((h) => hitNode(h.path, isTag ? "" : q, h.snippet)),
            ]);
        } catch (err) {
            showResults([el("div", { class: "results-head" }, "Sökningen misslyckades: " + err.message)]);
        }
    }

    // ---------- Note view / edit ----------
    function setCrumbs(path) {
        const c = $("#crumbs");
        if (!path) return c.replaceChildren();
        const folder = folderOf(path);
        c.replaceChildren(folder ? folder.replace(/\//g, " / ") + " / " : "", el("b", {}, baseName(path)));
    }

    function updateToolbar() {
        const has = !!state.current;
        const canWrite = has && state.current.writable;
        $("#btn-edit").classList.toggle("hidden", !canWrite || state.editing);
        $("#btn-save").classList.toggle("hidden", !state.editing);
        $("#btn-cancel").classList.toggle("hidden", !state.editing);
        $("#btn-more").classList.toggle("hidden", !has);
        document.querySelectorAll('#more-menu [data-act="rename"], #more-menu [data-act="delete"]').forEach((b) => b.classList.toggle("hidden", !canWrite));
        if (has) $("#deep-link").href = state.current.deepLink;
    }

    function isDirty() {
        return state.editing && state.current && $("#editor").value !== state.current.content;
    }

    function showView() {
        $("#welcome").classList.add("hidden");
        $("#editor-wrap").classList.add("hidden");
        $("#view").classList.remove("hidden");
        renderMarkdown(state.current.content);
        renderBacklinks();
    }

    function renderBacklinks() {
        const bl = (state.current.backlinks || []).filter((p) => p !== state.current.path);
        const box = $("#backlinks");
        if (!bl.length) return box.classList.add("hidden");
        box.replaceChildren(
            el("h3", {}, `Länkar hit (${bl.length})`),
            el("ul", { class: "note-list" }, ...bl.map((p) => el("li", {}, el("a", { class: "item", href: noteHref(p), title: p }, el("span", { class: "name" }, baseName(p)))))),
        );
        box.classList.remove("hidden");
    }

    function enterEdit() {
        if (!state.current || !state.current.writable) return;
        state.editing = true;
        const ed = $("#editor");
        ed.value = state.current.content;
        $("#view").classList.add("hidden");
        $("#backlinks").classList.add("hidden");
        $("#editor-wrap").classList.remove("hidden");
        updateToolbar();
        ed.focus();
        $("#save-state").textContent = "";
    }

    function exitEdit() {
        state.editing = false;
        updateToolbar();
        showView();
        $("#save-state").textContent = "";
    }

    async function save(content, { force = false } = {}) {
        const cur = state.current;
        $("#save-state").textContent = "Sparar…";
        try {
            const res = await api("PUT", "/web/api/note", { path: cur.path, content, expectedMtime: force ? null : cur.mtime });
            cur.content = content;
            cur.mtime = res.mtime;
            const n = state.notes.find((x) => x.path === cur.path);
            if (n) n.mtime = res.mtime;
            renderRecent();
            $("#save-state").textContent = "Sparad " + new Date().toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });
            return true;
        } catch (err) {
            $("#save-state").textContent = "";
            if (err.status === 409 && err.data && err.data.error === "conflict") {
                if (confirm("Anteckningen har ändrats någon annanstans sedan du öppnade den.\n\nOK = skriv över med din version\nAvbryt = behåll din redigering öppen (inget sparas)")) {
                    return save(content, { force: true });
                }
                return false;
            }
            toast("Kunde inte spara: " + err.message, true, 5000);
            return false;
        }
    }

    async function openNote(path, heading) {
        $("#save-state").textContent = "";
        try {
            const note = await api("GET", "/web/api/note?path=" + encodeURIComponent(path));
            state.current = note;
            state.editing = false;
            document.title = `${baseName(path)} – ${state.info ? state.info.vaultName : "Obsidian"}`;
            setCrumbs(path);
            updateToolbar();
            showView();
            revealInTree(path);
            markActive();
            const target = heading && document.getElementById("h-" + heading.toLowerCase().replace(/\s+/g, "-"));
            if (target) target.scrollIntoView();
            else $("#content").scrollTop = 0;
        } catch (err) {
            if (err.status === 404) {
                toast("Anteckningen finns inte: " + path, true);
                location.hash = "";
            } else {
                toast("Kunde inte öppna: " + err.message, true);
            }
        }
    }

    function showWelcome() {
        state.current = null;
        state.editing = false;
        setCrumbs(null);
        updateToolbar();
        $("#view").classList.add("hidden");
        $("#editor-wrap").classList.add("hidden");
        $("#backlinks").classList.add("hidden");
        $("#welcome").classList.remove("hidden");
        document.title = state.info ? state.info.vaultName : "Obsidian";
        markActive();
    }

    // ---------- Actions ----------
    async function createNote(suggested) {
        const folder = state.current ? folderOf(state.current.path) : "";
        let name = suggested || prompt("Namn på ny anteckning (sökväg med / för mapp):", folder ? folder + "/" : "");
        if (!name) return;
        name = name.trim().replace(/^\/+/, "");
        if (!/\.md$/i.test(name)) name += ".md";
        try {
            await api("PUT", "/web/api/note", { path: name, content: "", create: true });
            await loadNotes();
            await go(name);
            enterEdit();
        } catch (err) {
            if (err.status === 409) {
                await go(name);
            } else {
                toast("Kunde inte skapa: " + err.message, true, 5000);
            }
        }
    }

    async function renameNote() {
        const cur = state.current;
        if (!cur) return;
        let to = prompt("Ny sökväg (länkar i andra anteckningar uppdateras inte):", cur.path);
        if (!to || to === cur.path) return;
        to = to.trim().replace(/^\/+/, "");
        if (!/\.md$/i.test(to)) to += ".md";
        try {
            await api("POST", "/web/api/move", { from: cur.path, to });
            await loadNotes();
            location.hash = noteHref(to);
            toast("Flyttad");
        } catch (err) {
            toast("Kunde inte flytta: " + err.message, true, 5000);
        }
    }

    async function deleteNote() {
        const cur = state.current;
        if (!cur || !confirm(`Radera "${cur.path}"?`)) return;
        try {
            await api("DELETE", "/web/api/note?path=" + encodeURIComponent(cur.path));
            state.current = null;
            await loadNotes();
            location.hash = "";
            toast("Raderad");
        } catch (err) {
            toast("Kunde inte radera: " + err.message, true, 5000);
        }
    }

    // ---------- Routing ----------
    function go(path) {
        const h = noteHref(path);
        if (location.hash === h) return route();
        location.hash = h;
    }

    let lastHash = location.hash;
    async function route() {
        if (isDirty() && !confirm("Du har osparade ändringar. Lämna ändå?")) {
            history.replaceState(null, "", lastHash || "#");
            return;
        }
        lastHash = location.hash;
        closeSidebar();
        const h = location.hash;
        if (h.startsWith("#/n/")) {
            const rest = h.slice(4);
            const [encPath, encHead] = rest.split("::");
            await openNote(decodeURIComponent(encPath), encHead ? decodeURIComponent(encHead) : "");
        } else if (h.startsWith("#/tag/")) {
            const tag = decodeURIComponent(h.slice(6));
            $("#search").value = "#" + tag;
            openSidebar();
            fullSearch("#" + tag);
        } else {
            showWelcome();
        }
    }

    // ---------- Sidebar (mobile) ----------
    function openSidebar() {
        document.body.classList.add("side-open");
        if (matchMedia("(max-width: 760px)").matches) $("#scrim").classList.remove("hidden");
    }
    function closeSidebar() {
        document.body.classList.remove("side-open");
        $("#scrim").classList.add("hidden");
    }

    // ---------- Events ----------
    function bind() {
        $("#btn-menu").addEventListener("click", openSidebar);
        $("#btn-close-side").addEventListener("click", closeSidebar);
        $("#scrim").addEventListener("click", closeSidebar);
        $("#btn-new").addEventListener("click", () => createNote());
        $("#btn-edit").addEventListener("click", enterEdit);
        $("#btn-cancel").addEventListener("click", () => {
            if (isDirty() && !confirm("Kasta osparade ändringar?")) return;
            exitEdit();
        });
        $("#btn-save").addEventListener("click", async () => {
            if (await save($("#editor").value)) exitEdit();
        });
        $("#btn-more").addEventListener("click", (e) => {
            e.stopPropagation();
            $("#more-menu").classList.toggle("hidden");
        });
        document.addEventListener("click", () => $("#more-menu").classList.add("hidden"));
        $("#more-menu").addEventListener("click", async (e) => {
            const act = e.target.closest("[data-act]")?.dataset.act;
            if (act === "rename") renameNote();
            if (act === "delete") deleteNote();
            if (act === "copy" && state.current) {
                try {
                    await navigator.clipboard.writeText(state.current.content);
                    toast("Kopierat");
                } catch {
                    toast("Kunde inte kopiera", true);
                }
            }
        });

        // Internal links & checkboxes in rendered view
        $("#view").addEventListener("click", (e) => {
            const a = e.target.closest("a.internal");
            if (a) {
                e.preventDefault();
                if (a.dataset.path) {
                    const heading = a.dataset.heading;
                    location.hash = noteHref(a.dataset.path) + (heading ? "::" + encodeURIComponent(heading.replace(/^\^/, "")) : "");
                } else if (state.info && !state.info.readOnly && confirm(`"${a.dataset.target}" finns inte. Skapa den?`)) {
                    createNote(newPathFor(a.dataset.target));
                }
            }
        });
        $("#view").addEventListener("change", async (e) => {
            const box = e.target;
            if (!(box instanceof HTMLInputElement) || box.type !== "checkbox" || !state.current) return;
            const updated = toggleTaskInSource(state.current.content, Number(box.dataset.taskIndex));
            if (updated === null) {
                box.checked = !box.checked;
                return toast("Hittade inte uppgiften i källtexten", true);
            }
            box.parentElement.classList.toggle("done", box.checked);
            if (!(await save(updated))) {
                box.checked = !box.checked;
                box.parentElement.classList.toggle("done", box.checked);
            } else {
                renderMarkdown(state.current.content);
            }
        });

        // Search
        const search = $("#search");
        search.addEventListener("input", () => quickFilter(search.value.trim()));
        search.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                fullSearch(search.value.trim());
            } else if (e.key === "Escape") {
                search.value = "";
                hideResults();
                search.blur();
            }
        });

        // Editor: Tab inserts indentation
        $("#editor").addEventListener("keydown", (e) => {
            if (e.key === "Tab" && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                const ed = e.target;
                const { selectionStart: s, selectionEnd: t } = ed;
                ed.setRangeText("\t", s, t, "end");
            }
        });
        $("#editor").addEventListener("input", () => {
            $("#save-state").textContent = isDirty() ? "Osparat" : "";
        });

        // Keyboard shortcuts
        document.addEventListener("keydown", async (e) => {
            const mod = e.ctrlKey || e.metaKey;
            const inField = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
            if (mod && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (state.editing && (await save($("#editor").value))) $("#save-state").textContent += " ✓";
                return;
            }
            if (mod && e.key.toLowerCase() === "e") {
                e.preventDefault();
                if (state.editing) {
                    if (!isDirty() || (await save($("#editor").value))) exitEdit();
                } else enterEdit();
                return;
            }
            if (e.altKey && e.key.toLowerCase() === "n") {
                e.preventDefault();
                createNote();
                return;
            }
            if (e.key === "Escape" && state.editing) {
                if (isDirty() && !confirm("Kasta osparade ändringar?")) return;
                exitEdit();
                return;
            }
            if (inField || mod || e.altKey) return;
            if (e.key === "/") {
                e.preventDefault();
                openSidebar();
                $("#search").focus();
            } else if (e.key === "e" && state.current) {
                e.preventDefault();
                enterEdit();
            }
        });

        window.addEventListener("hashchange", route);
        window.addEventListener("beforeunload", (e) => {
            if (isDirty()) {
                e.preventDefault();
                e.returnValue = "";
            }
        });
    }

    // ---------- Live refresh ----------
    async function poll() {
        if (document.hidden) return;
        try {
            await loadNotes();
            const cur = state.current;
            if (cur && !state.editing) {
                const n = state.notes.find((x) => x.path === cur.path);
                if (n && n.mtime && cur.mtime && n.mtime > cur.mtime) {
                    const scroll = $("#content").scrollTop;
                    const fresh = await api("GET", "/web/api/note?path=" + encodeURIComponent(cur.path));
                    state.current = fresh;
                    showView();
                    $("#content").scrollTop = scroll;
                    toast("Uppdaterad från en annan enhet");
                }
            }
        } catch {
            /* offline — try again later */
        }
    }

    // ---------- Init ----------
    async function init() {
        bind();
        try {
            state.info = await api("GET", "/web/api/info");
            $("#vault-name").textContent = state.info.vaultName;
            $("#btn-new").classList.toggle("hidden", state.info.readOnly);
            await loadNotes();
            loadTags().catch(() => {});
        } catch (err) {
            toast("Kunde inte ladda valvet: " + err.message, true, 8000);
        }
        await route();
        setInterval(poll, 20000);
        document.addEventListener("visibilitychange", () => {
            if (!document.hidden) poll();
        });
    }

    init();
})();
