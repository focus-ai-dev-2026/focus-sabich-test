// Secrets guard: a PreToolUse hook that keeps Claude away from .env.local.
//
// It runs before Read, Grep, Glob, Edit, Write, NotebookEdit, Bash and PowerShell
// (registered in .claude/settings.json). It reads the tool call as JSON on stdin and
// blocks it (exit code 2, reason on stderr) when the call could read, search, edit or
// show .env.local. Everything else passes (exit code 0).
//
// Allowed on purpose: .env.example, and git commands that only check that the file is
// ignored (git check-ignore, git status).
//
// A hook reads the text of a call, so it cannot follow every indirect route a shell
// command can take. It blocks the common ones: the name itself, wildcards that expand
// to it, a variable inside its name, and recursive searches over a folder that holds it.
//
// Test: echo '{"tool_name":"Read","tool_input":{"file_path":"x/.env.local"}}' | node .claude/hooks/secrets-guard.mjs

import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const SECRET = ".env.local";

function block(reason) {
  process.stderr.write(
    `נחסם על ידי secrets-guard: ${reason} הקובץ ${SECRET} שייך למשתמש, ואין לקרוא, לחפש, לשנות או להציג אותו.\n`,
  );
  process.exit(2);
}

const hasWildcard = (text) => /[*?[{]/.test(text);
const lastSegment = (text) => text.split(/[\\/]/).filter(Boolean).pop() ?? text;
const mentionsSecret = (text) => text.toLowerCase().includes(SECRET);

/** Expands {a,b} braces: ".env.{local,x}" becomes [".env.local", ".env.x"]. */
function expandBraces(pattern) {
  const match = pattern.match(/\{([^{}]*)\}/);
  if (!match) return [pattern];
  const before = pattern.slice(0, match.index);
  const after = pattern.slice(match.index + match[0].length);
  return match[1].split(",").flatMap((part) => expandBraces(before + part + after));
}

/**
 * True when one name pattern with wildcards (* ? [..] {..}) can match ".env.local".
 * dotRule: in bash and zsh a wildcard never matches a leading dot, so "*" and "*.local"
 * skip the file, while ".env*" and ".*" reach it.
 */
function globMatchesSecret(pattern, dotRule) {
  return expandBraces(pattern).some((one) => {
    if (dotRule && !one.startsWith(".")) return false;
    let source = "";
    for (let i = 0; i < one.length; i++) {
      const char = one[i];
      if (char === "*") source += ".*";
      else if (char === "?") source += ".";
      else if (char === "[" && one.indexOf("]", i + 2) !== -1) {
        const end = one.indexOf("]", i + 2);
        source += `[${one.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = end;
      } else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    try {
      return new RegExp(`^${source}$`, "i").test(SECRET);
    } catch {
      return true; // a pattern we cannot read counts as a match
    }
  });
}

/** True when a folder holds .env.local: the project, a parent of it, or a folder with the file one level down. */
function folderHoldsSecret(folder, projectDir) {
  try {
    if (!statSync(folder).isDirectory()) return false;
  } catch {
    return false;
  }
  const relative = path.relative(folder, projectDir);
  if (!relative.startsWith("..") && !path.isAbsolute(relative)) return true;
  if (existsSync(path.join(folder, SECRET))) return true;
  try {
    return readdirSync(folder, { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && entry.name !== "node_modules" && existsSync(path.join(folder, entry.name, SECRET)),
    );
  } catch {
    return false;
  }
}

// ---------- File tools: Read, Grep, Glob, Edit, Write, NotebookEdit ----------

function checkFileTool(toolName, input) {
  // Only the fields that name files, never the content being written, so code and
  // docs that mention the file by name can still be edited.
  const fields = { file_path: input.file_path, notebook_path: input.notebook_path, path: input.path, glob: input.glob };
  if (toolName === "Glob") fields.pattern = input.pattern;

  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== "string" || value === "") continue;
    if (mentionsSecret(value)) block(`${toolName} פונה ל-${SECRET}.`);
    const isPattern = field === "glob" || field === "pattern";
    if (isPattern && hasWildcard(value) && globMatchesSecret(lastSegment(value), false)) {
      block(`התבנית ${value} יכולה להתאים ל-${SECRET}.`);
    }
  }
}

// ---------- Terminal: Bash and PowerShell ----------

const ALLOWED_GIT = /^\s*git\s+(check-ignore|status)\b[^;&|<>`$()\n]*$/;

// Options that leave a file out of a search: --exclude=X, -Exclude X, -not -name X, ! -name X, -g '!X', --glob='!X'.
const EXCLUSION_SOURCE = String.raw`(?:--exclude(?:=|\s+)|-Exclude\s+|(?:-not|!)\s+-i?(?:name|path)\s+|(?:--glob(?:=|\s+)|-g\s*)['"]?!)['"]?([^\s'"]+)['"]?`;

/** Removes the options that leave .env.local out, and reports whether there was one. */
function removeExclusions(command) {
  let found = false;
  const rest = command.replace(new RegExp(EXCLUSION_SOURCE, "gi"), (whole, value) => {
    const name = lastSegment(value.replace(/^!/, ""));
    if (mentionsSecret(name) || (hasWildcard(name) && globMatchesSecret(name, false))) {
      found = true;
      return " ";
    }
    return whole;
  });
  return { rest, found };
}

const SEARCH_TOOLS = /^(grep|egrep|fgrep|rg|ag|findstr|select-string|sls)$/i;

/** True when one command in the line reads every file under a folder. */
function isRecursiveRead(name, args, command) {
  const lower = name.toLowerCase();
  if (/^(grep|egrep|fgrep)$/.test(lower)) {
    return args.some((arg) => /^--(dereference-)?recursive$/.test(arg) || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(arg));
  }
  if (lower === "rg") return args.some((arg) => /^(--hidden|-uu+|-\.)$/.test(arg)); // rg skips dot files unless told otherwise
  if (lower === "ag") return args.some((arg) => /^(--hidden|-u|--unrestricted)$/.test(arg));
  if (lower === "findstr") return args.some((arg) => /^\/s$/i.test(arg));
  if (lower === "find") return /\s-(exec|execdir|ok|okdir)\b|\|\s*xargs\b/.test(command);
  if (/^(get-childitem|gci|dir)$/.test(lower)) {
    return args.some((arg) => /^-r(e(c(u(r(se?)?)?)?)?)?$/i.test(arg)) && /select-string|\bsls\b|get-content|\bgc\b/i.test(command);
  }
  return false;
}

/** True when the command only reads files that cannot be .env.local: --include=*.ts, -g '*.ts', -t ts, -name '*.ts', -Include *.ts. */
function narrowedToSafeFiles(args) {
  const includes = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const joined = arg.match(/^(--include|--glob|--type|-Include|-Filter)=(.+)$/i);
    if (joined) includes.push(/^--type$/i.test(joined[1]) ? "type" : joined[2]);
    else if (/^(-t|--type)$/.test(arg) && args[i + 1]) includes.push(args[++i] === "all" ? "*" : "type");
    else if (/^(--include|--glob|-g|-Include|-Filter|-name|-iname)$/i.test(arg) && args[i + 1]) {
      const negated = /^(!|-not)$/.test(args[i - 1] ?? "");
      const value = args[++i];
      if (!negated && !value.startsWith("!")) includes.push(value);
    }
  }
  return (
    includes.length > 0 &&
    includes.every((value) => value === "type" || !(mentionsSecret(value) || globMatchesSecret(lastSegment(value), false)))
  );
}

/** The folders a recursive read goes over. Search tools take the pattern first; find and gci take only folders. */
function rootsOf(name, args, cwd) {
  const lower = name.toLowerCase();
  let folders;
  if (lower === "find") {
    const stop = args.findIndex((arg) => /^[-!(]/.test(arg));
    folders = stop === -1 ? args : args.slice(0, stop);
  } else {
    // findstr options look like /s; everywhere else a leading / is an absolute path.
    const isOption = (arg) => arg.startsWith("-") || (lower === "findstr" && /^\/[a-z?]/i.test(arg));
    const plain = args.filter((arg) => !isOption(arg));
    folders = SEARCH_TOOLS.test(name) ? plain.slice(1) : plain;
  }
  if (folders.length === 0) return [cwd];
  return folders.map((folder) => path.resolve(cwd, folder.replace(/^~(?=\/|$)/, process.env.HOME ?? "~")));
}

function checkCommand(toolName, command, cwd, projectDir) {
  if (ALLOWED_GIT.test(command)) return;

  const { rest, found: excluded } = removeExclusions(command);
  // Quotes, backslashes and backticks can split the name (".env"".local", .env\.local); drop them.
  const plain = rest.replace(/["'`\\]/g, "");

  // 1. The name itself.
  if (mentionsSecret(plain)) block(`הפקודה מזכירה את ${SECRET}.`);

  // 2. Wildcards that expand to it, and 3. a variable inside its name.
  // PowerShell wildcards also match names that start with a dot, and so does zsh or bash with dotglob.
  const dotRule = toolName === "Bash" && !/dotglob|globdots|GLOBIGNORE|\([^)]*D[^)]*\)/.test(command);
  for (const token of plain.split(/[\s;|&<>()=]+/)) {
    if (!token) continue;
    // PowerShell lists paths with commas (gc a,b); braces use commas too, so check the whole token and each part.
    for (const part of new Set([token, ...token.split(",")])) {
      const name = lastSegment(part);
      if (hasWildcard(name) && globMatchesSecret(name, dotRule)) block(`התבנית ${part} יכולה להתאים ל-${SECRET}.`);
      if (/\.(env|local)/i.test(name) && /[$%]/.test(name)) block(`השם ${part} יכול להפוך ל-${SECRET}.`);
    }
  }

  // 4. Recursive reads over a folder that holds it: grep -r, rg --hidden, find -exec or | xargs, gci -Recurse | sls.
  if (excluded) return;
  for (const segment of rest.split(/\|\||&&|[;|\n]/)) {
    const [first, ...args] = segment.replace(/["']/g, "").trim().split(/\s+/).filter(Boolean);
    if (!first) continue;
    const name = path.basename(first);
    if (!isRecursiveRead(name, args, rest) || narrowedToSafeFiles(args)) continue;
    if (rootsOf(name, args, cwd).some((root) => folderHoldsSecret(root, projectDir))) {
      block(`הפקודה קוראת את כל הקבצים בתיקייה, וגם את ${SECRET}. אפשר להוסיף החרגה, למשל --exclude='.env*'.`);
    }
  }
}

// ---------- Main ----------

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (raw += chunk));
process.stdin.on("end", () => {
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    block("לא הצלחתי לקרוא את הקריאה לכלי, ולכן היא נחסמה ליתר ביטחון.");
  }
  const toolName = event.tool_name ?? "";
  const input = event.tool_input ?? {};
  const cwd = event.cwd || process.cwd();
  const projectDir = process.env.CLAUDE_PROJECT_DIR || cwd;

  if (toolName === "Bash" || toolName === "PowerShell") {
    if (typeof input.command === "string") checkCommand(toolName, input.command, cwd, projectDir);
  } else {
    checkFileTool(toolName, input);
  }
  process.exit(0);
});
