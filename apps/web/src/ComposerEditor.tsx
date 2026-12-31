import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { Extension, markInputRule, type JSONContent } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import { Placeholder } from '@tiptap/extension-placeholder';
import { TaskList } from '@tiptap/extension-task-list';
import { TaskItem } from '@tiptap/extension-task-item';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { findMentionQuery, findMentionRanges, hasSemanticRichHtml, looksLikeMarkdown, serializeMarkdown } from './composer-md.ts';

export interface ComposerEditorHandle {
  focus: (toEnd?: boolean) => void;
  insertMention: (name: string) => void;
  startMention: () => void;
}

interface ComposerEditorProps {
  value: string;
  placeholder: string;
  mentionNames: string[];
  hasCandidates: boolean;
  onChange: (md: string) => void;
  onMentionQuery: (query: string | null) => void;
  onMentionKey: (key: 'ArrowDown' | 'ArrowUp' | 'Enter' | 'Tab' | 'Escape') => void;
  onSend: () => void;
  onPasteFiles: (files: File[]) => void;
}

const mentionDecorKey = new PluginKey('acMentionHighlight');

// Inline ProseMirror decoration that highlights @member / @all mentions live
// without turning them into rigid atomic nodes (so IME, Backspace, and copy/paste
// remain completely natural).
function createMentionHighlightExtension(namesRef: { current: string[] }) {
  return Extension.create({
    name: 'acMentionHighlight',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: mentionDecorKey,
          props: {
            decorations(state) {
              const names = namesRef.current;
              const decos: Decoration[] = [];
              state.doc.descendants((node, pos) => {
                if (node.type.name === 'codeBlock') return false;
                if (!node.isText || !node.text) return;
                if (node.marks.some(m => m.type.name === 'code' || m.type.name === 'link')) return;
                for (const r of findMentionRanges(node.text, names)) {
                  decos.push(Decoration.inline(pos + r.from, pos + r.to, { class: 'mention' }));
                }
              });
              return DecorationSet.create(state.doc, decos);
            },
          },
        }),
      ];
    },
  });
}

// Allow **加粗** and ~~删除线~~ right after CJK / punctuation without needing a leading space.
const CjkMarkRules = Extension.create({
  name: 'acCjkMarkRules',
  addInputRules() {
    const rules = [];
    const { bold, strike } = this.editor.schema.marks;
    if (bold) rules.push(markInputRule({ find: /(?<!\*)\*\*([^*\s](?:[^*]*?[^*\s])?)\*\*$/, type: bold }));
    if (strike) rules.push(markInputRule({ find: /(?<!~)~~([^~\s](?:[^~]*?[^~\s])?)~~$/, type: strike }));
    return rules;
  },
});

function parseDraftDoc(editor: NonNullable<ReturnType<typeof useEditor>>, md: string): JSONContent | string {
  if (!md) return '';
  if (!editor.markdown) return md;
  const doc = editor.markdown.parse(md);
  // Preserve trailing blank line (e.g. from `引用到输入框`, which ends with `\n\n`)
  // so focus('end') places the cursor on a fresh paragraph below a trailing blockquote/code block.
  if (doc?.type === 'doc' && Array.isArray(doc.content) && /\n\n$/.test(md)) {
    const last = doc.content[doc.content.length - 1];
    if (!last || last.type !== 'paragraph' || (last.content && last.content.length > 0)) {
      return { ...doc, content: [...doc.content, { type: 'paragraph' }] };
    }
  }
  return doc;
}

function activeMentionBeforeCursor(editor: NonNullable<ReturnType<typeof useEditor>>) {
  const { $from } = editor.state.selection;
  if ($from.parent.type.name === 'codeBlock') return null;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  return findMentionQuery(textBefore);
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(
  { value, placeholder, mentionNames, hasCandidates, onChange, onMentionQuery, onMentionKey, onSend, onPasteFiles },
  ref,
) {
  const onChangeRef = useRef(onChange);
  const onMentionQueryRef = useRef(onMentionQuery);
  const onMentionKeyRef = useRef(onMentionKey);
  const onSendRef = useRef(onSend);
  const onPasteFilesRef = useRef(onPasteFiles);
  const hasCandidatesRef = useRef(hasCandidates);
  const mentionNamesRef = useRef(mentionNames);
  const placeholderRef = useRef(placeholder);
  const pastePlainRef = useRef(false);
  const pastePlainTimerRef = useRef<number | null>(null);
  const lastEmittedRef = useRef<string | null>(null);
  const editorRef = useRef<ReturnType<typeof useEditor>>(null);

  onChangeRef.current = onChange;
  onMentionQueryRef.current = onMentionQuery;
  onMentionKeyRef.current = onMentionKey;
  onSendRef.current = onSend;
  onPasteFilesRef.current = onPasteFiles;
  hasCandidatesRef.current = hasCandidates;
  mentionNamesRef.current = mentionNames;
  placeholderRef.current = placeholder;

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        underline: false,
        link: {
          openOnClick: false,
          autolink: true,
          HTMLAttributes: { rel: 'noreferrer noopener', target: '_blank' },
        },
        trailingNode: false,
      }),
      CjkMarkRules,
      TaskList,
      TaskItem.configure({ nested: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
      }),
      Markdown.configure({
        markedOptions: { gfm: true, breaks: true },
      }),
      createMentionHighlightExtension(mentionNamesRef),
    ],
    [],
  );

  const editor = useEditor({
    extensions,
    content: '',
    editorProps: {
      attributes: {
        class: 'composer-pm',
        'aria-label': '输入消息',
      },
      clipboardTextSerializer(slice) {
        return serializeMarkdown({ type: 'doc', content: (slice.content.toJSON() as JSONContent[] | null) ?? [] });
      },
      handleDrop(_view, event) {
        // Let outer ChatView's onDrop handle dragged files/images without ProseMirror
        // inserting raw file URI or HTML text into the composer.
        if (event.dataTransfer?.files?.length) return true;
        return false;
      },
      handleKeyDown(view, event) {
        // Never intercept while IME is composing (Chinese/Japanese/Korean input).
        if (event.isComposing || view.composing || event.keyCode === 229) return false;

        // Track Ctrl/Cmd+Shift+V so the upcoming paste event inserts literal text.
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'v') {
          pastePlainRef.current = true;
          if (pastePlainTimerRef.current !== null) clearTimeout(pastePlainTimerRef.current);
          pastePlainTimerRef.current = window.setTimeout(() => { pastePlainRef.current = false; }, 300);
          return false;
        }

        // @mention popup keyboard navigation.
        if (hasCandidatesRef.current) {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Tab' || event.key === 'Escape') {
            event.preventDefault();
            onMentionKeyRef.current(event.key);
            return true;
          }
        }

        // Ctrl/Cmd+Enter always sends.
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
          event.preventDefault();
          onSendRef.current();
          return true;
        }

        // Plain Enter sends (consistent with AgentChat's chat composer & Claude/Codex/Antigravity).
        if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          onSendRef.current();
          return true;
        }

        // Shift+Enter inserts a context-aware newline (next list item, code newline,
        // ```lang fence conversion, exit empty list/quote, or new paragraph so block
        // Markdown input rules like `# `, `- `, `> `, ```` ``` ```` work on line 2+).
        if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
          const ed = editorRef.current;
          if (!ed) return false;
          event.preventDefault();
          const { $from } = ed.state.selection;
          const parentName = $from.parent.type.name;

          if (parentName === 'codeBlock') {
            const text = $from.parent.textContent;
            if ($from.parentOffset === text.length && text.endsWith('\n')) {
              // Pressing Shift+Enter on a trailing empty line inside a code block exits cleanly.
              const pos = $from.pos;
              ed.chain().deleteRange({ from: pos - 1, to: pos }).exitCode().run();
            } else {
              ed.commands.newlineInCode();
            }
            return true;
          }

          // Typing ```ts + Shift+Enter turns the line directly into a fenced code block.
          if (parentName === 'paragraph') {
            const fence = /^```([a-zA-Z0-9_+#.-]*)$/.exec($from.parent.textContent);
            if (fence && $from.parentOffset === $from.parent.content.size) {
              const from = $from.start();
              const to = $from.end();
              ed.chain().deleteRange({ from, to }).setCodeBlock(fence[1] ? { language: fence[1] } : undefined).run();
              return true;
            }
          }

          // Inside a task item or list item: Shift+Enter splits to the next item (or lifts out if empty).
          if (ed.isActive('taskItem')) {
            if ($from.parent.content.size === 0) ed.commands.liftListItem('taskItem');
            else ed.commands.splitListItem('taskItem');
            return true;
          }
          if (ed.isActive('listItem')) {
            if ($from.parent.content.size === 0) ed.commands.liftListItem('listItem');
            else ed.commands.splitListItem('listItem');
            return true;
          }

          // Empty paragraph inside a blockquote: Shift+Enter exits the blockquote.
          if (ed.isActive('blockquote') && $from.parent.content.size === 0) {
            ed.commands.lift('blockquote');
            return true;
          }

          // Normal paragraph / heading / non-empty blockquote line: split block.
          ed.commands.splitBlock();
          return true;
        }

        return false;
      },
      handlePaste(view, event) {
        const dt = event.clipboardData;
        if (!dt) return false;

        // 1) File / image attachments (screenshots, copied files).
        const files: File[] = [];
        if (dt.files?.length) {
          for (const f of Array.from(dt.files)) files.push(f);
        } else if (dt.items?.length) {
          for (const it of Array.from(dt.items)) {
            if (it.kind === 'file') {
              const f = it.getAsFile();
              if (f) files.push(f);
            }
          }
        }
        if (files.length) {
          onPasteFilesRef.current(files);
          if (!dt.getData('text/plain')) return true;
        }

        // 2) Explicit Ctrl/Cmd+Shift+V plain-text paste: bypass Markdown parsing.
        const forcePlain = pastePlainRef.current;
        pastePlainRef.current = false;
        if (forcePlain) return false;

        // Inside a code block, always paste verbatim text.
        if (view.state.selection.$from.parent.type.name === 'codeBlock') return false;

        const plain = dt.getData('text/plain');
        const html = dt.getData('text/html');
        if (!plain) return false;

        // 3) Smart Markdown paste: render pasted Markdown when clipboard has no
        //    semantic rich HTML (e.g. raw .md from VS Code / Notepad / terminal).
        if ((!html || !hasSemanticRichHtml(html)) && looksLikeMarkdown(plain)) {
          const ed = editorRef.current;
          if (ed?.markdown) {
            const parsed = ed.markdown.parse(plain);
            if (parsed?.content?.length) {
              const singlePara = !/[\r\n]/.test(plain)
                && parsed.content.length === 1
                && parsed.content[0]?.type === 'paragraph';
              const payload = singlePara ? (parsed.content[0]!.content ?? []) : parsed.content;
              if (payload.length) {
                event.preventDefault();
                ed.commands.insertContent(payload);
                return true;
              }
            }
          }
        }
        return false;
      },
    },
    onUpdate({ editor: ed }) {
      const md = serializeMarkdown(ed.getJSON());
      lastEmittedRef.current = md;
      onChangeRef.current(md);
      const m = activeMentionBeforeCursor(ed);
      onMentionQueryRef.current(m ? m.query : null);
    },
    onSelectionUpdate({ editor: ed }) {
      const m = activeMentionBeforeCursor(ed);
      onMentionQueryRef.current(m ? m.query : null);
    },
  });

  editorRef.current = editor;

  useEffect(() => () => {
    if (pastePlainTimerRef.current !== null) clearTimeout(pastePlainTimerRef.current);
  }, []);

  // Sync initial draft and external draft changes (sent clear, actions.quote,
  // actions.mention, group switch, or raw → rich toggle) via parseDraftDoc so
  // trailing blank lines after quotes are always preserved.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (value === lastEmittedRef.current) return;
    const isInitial = lastEmittedRef.current === null;
    lastEmittedRef.current = value;
    if (!value) {
      if (!isInitial) editor.commands.setContent('', { emitUpdate: false });
    } else {
      editor.commands.setContent(parseDraftDoc(editor, value), { emitUpdate: false });
    }
  }, [editor, value]);

  // Refresh inline @mention decorations when group member names change.
  const namesKey = mentionNames.join('\0');
  useEffect(() => {
    if (!editor || editor.isDestroyed || editor.view.composing) return;
    editor.view.dispatch(editor.state.tr.setMeta(mentionDecorKey, true));
  }, [editor, namesKey]);

  // Refresh dynamic placeholder when group name changes.
  useEffect(() => {
    if (!editor || editor.isDestroyed || editor.view.composing) return;
    editor.view.dispatch(editor.state.tr);
  }, [editor, placeholder]);

  useImperativeHandle(ref, () => ({
    focus(toEnd = false) {
      if (!editor || editor.isDestroyed) return;
      editor.commands.focus(toEnd ? 'end' : undefined);
      if (toEnd) {
        const dom = editor.view.dom;
        dom.scrollTop = dom.scrollHeight;
      }
    },
    insertMention(name: string) {
      if (!editor || editor.isDestroyed) return;
      const m = activeMentionBeforeCursor(editor);
      const { $from } = editor.state.selection;
      const insert = `@${name} `;
      if (m) {
        const from = Math.max(0, $from.pos - m.rawLength);
        editor.chain().focus().insertContentAt({ from, to: $from.pos }, insert).run();
      } else {
        editor.chain().focus().insertContent(insert).run();
      }
      onMentionQueryRef.current(null);
    },
    startMention() {
      if (!editor || editor.isDestroyed) return;
      const { $from } = editor.state.selection;
      const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
      const insert = (before && !/\s$/.test(before) ? ' ' : '') + '@';
      editor.chain().focus().insertContent(insert).run();
      onMentionQueryRef.current('');
    },
  }), [editor]);

  return (
    <div className="composer-editor">
      <EditorContent editor={editor} />
    </div>
  );
});
