import type {
  Candle,
  ScriptEvaluationResult,
  ScriptPlotLine,
  ScriptShapeEvent,
  SignalDirection,
} from '../types.ts';

const MAX_SCRIPT_CHARS = 65_536;
const MAX_EXECUTION_STEPS = 3_000_000;

type TokenType =
  | 'IDENT'
  | 'NUMBER'
  | 'STRING'
  | 'OP'
  | 'LPAREN'
  | 'RPAREN'
  | 'LBRACE'
  | 'RBRACE'
  | 'LBRACKET'
  | 'RBRACKET'
  | 'COMMA'
  | 'DOT'
  | 'COLON'
  | 'SEMICOLON'
  | 'KEYWORD'
  | 'EOF';

interface Token {
  type: TokenType;
  value: string;
  line: number;
}

const KEYWORDS = new Set([
  'local',
  'if',
  'then',
  'elseif',
  'else',
  'end',
  'for',
  'while',
  'do',
  'function',
  'return',
  'break',
  'and',
  'or',
  'not',
  'true',
  'false',
  'nil',
]);

class ScriptSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptSyntaxError';
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }

    // Comments: -- ... or --[[ ... ]]
    if (ch === '-' && source[i + 1] === '-') {
      i += 2;
      if (source[i] === '[' && source[i + 1] === '[') {
        i += 2;
        while (i < len && !(source[i] === ']' && source[i + 1] === ']')) {
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        i += 2;
      } else {
        while (i < len && source[i] !== '\n') i += 1;
      }
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i += 1;
      let str = '';
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          const next = source[i + 1];
          if (next === 'n') str += '\n';
          else if (next === 't') str += '\t';
          else str += next;
          i += 2;
        } else {
          if (source[i] === '\n') line += 1;
          str += source[i];
          i += 1;
        }
      }
      if (i >= len) {
        throw new ScriptSyntaxError(`Linha ${startLine}: string não fechada.`);
      }
      i += 1;
      tokens.push({ type: 'STRING', value: str, line: startLine });
      continue;
    }

    // Numbers
    if ((ch >= '0' && ch <= '9') || (ch === '.' && source[i + 1] >= '0' && source[i + 1] <= '9')) {
      let numStr = '';
      let hasDot = false;
      while (i < len) {
        const c = source[i];
        if (c >= '0' && c <= '9') {
          numStr += c;
          i += 1;
        } else if (c === '.' && !hasDot && source[i + 1] !== '.') {
          hasDot = true;
          numStr += c;
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({ type: 'NUMBER', value: numStr, line });
      continue;
    }

    // Identifiers / keywords
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let ident = '';
      while (i < len) {
        const c = source[i];
        if (
          (c >= 'a' && c <= 'z') ||
          (c >= 'A' && c <= 'Z') ||
          (c >= '0' && c <= '9') ||
          c === '_'
        ) {
          ident += c;
          i += 1;
        } else {
          break;
        }
      }
      tokens.push({
        type: KEYWORDS.has(ident) ? 'KEYWORD' : 'IDENT',
        value: ident,
        line,
      });
      continue;
    }

    // Multi-char operators
    const two = source.slice(i, i + 2);
    if (two === '==' || two === '~=' || two === '!=' || two === '<=' || two === '>=' || two === '..') {
      tokens.push({ type: 'OP', value: two === '!=' ? '~=' : two, line });
      i += 2;
      continue;
    }

    // Single-char delimiters & operators
    switch (ch) {
      case '(':
        tokens.push({ type: 'LPAREN', value: ch, line });
        i += 1;
        break;
      case ')':
        tokens.push({ type: 'RPAREN', value: ch, line });
        i += 1;
        break;
      case '{':
        tokens.push({ type: 'LBRACE', value: ch, line });
        i += 1;
        break;
      case '}':
        tokens.push({ type: 'RBRACE', value: ch, line });
        i += 1;
        break;
      case '[':
        tokens.push({ type: 'LBRACKET', value: ch, line });
        i += 1;
        break;
      case ']':
        tokens.push({ type: 'RBRACKET', value: ch, line });
        i += 1;
        break;
      case ',':
        tokens.push({ type: 'COMMA', value: ch, line });
        i += 1;
        break;
      case '.':
        tokens.push({ type: 'DOT', value: ch, line });
        i += 1;
        break;
      case ':':
        tokens.push({ type: 'COLON', value: ch, line });
        i += 1;
        break;
      case ';':
        tokens.push({ type: 'SEMICOLON', value: ch, line });
        i += 1;
        break;
      case '=':
      case '+':
      case '-':
      case '*':
      case '/':
      case '%':
      case '^':
      case '<':
      case '>':
      case '#':
        tokens.push({ type: 'OP', value: ch, line });
        i += 1;
        break;
      default:
        throw new ScriptSyntaxError(`Linha ${line}: caractere inesperado "${ch}".`);
    }
  }

  tokens.push({ type: 'EOF', value: '', line });
  return tokens;
}

// ============================================================================
// AST Definitions
// ============================================================================
type Expr =
  | { kind: 'literal'; value: number | string | boolean | null }
  | { kind: 'ident'; name: string }
  | { kind: 'table'; entries: Array<{ key?: string; value: Expr }> }
  | { kind: 'unary'; op: string; expr: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'member'; object: Expr; property: string }
  | { kind: 'index'; object: Expr; index: Expr }
  | { kind: 'call'; callee: Expr; args: Expr[]; callId: number }
  | { kind: 'methodCall'; object: Expr; method: string; args: Expr[] };

type Stmt =
  | { kind: 'assign'; isLocal: boolean; name: string; value: Expr | null }
  | { kind: 'expr'; expr: Expr }
  | {
      kind: 'if';
      branches: Array<{ test: Expr; body: Stmt[] }>;
      elseBody: Stmt[];
    }
  | {
      kind: 'forNum';
      varName: string;
      start: Expr;
      stop: Expr;
      step: Expr | null;
      body: Stmt[];
    }
  | {
      kind: 'while';
      test: Expr;
      body: Stmt[];
    }
  | {
      kind: 'funcDecl';
      isLocal: boolean;
      name: string;
      params: string[];
      body: Stmt[];
    }
  | {
      kind: 'return';
      value: Expr | null;
    }
  | {
      kind: 'break';
    };

class Parser {
  private tokens: Token[];
  private pos = 0;
  private callCounter = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  private advance(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos += 1;
    return tok;
  }

  private match(type: TokenType, value?: string): boolean {
    const tok = this.peek();
    if (tok.type !== type) return false;
    if (value !== undefined && tok.value !== value) return false;
    this.advance();
    return true;
  }

  private expect(type: TokenType, value?: string): Token {
    const tok = this.peek();
    if (tok.type !== type || (value !== undefined && tok.value !== value)) {
      throw new ScriptSyntaxError(
        `Linha ${tok.line}: esperado "${value ?? type}", encontrado "${tok.value || tok.type}".`,
      );
    }
    return this.advance();
  }

  public parseProgram(): Stmt[] {
    const stmts: Stmt[] = [];
    while (this.peek().type !== 'EOF') {
      if (this.match('SEMICOLON')) continue;
      stmts.push(this.parseStatement());
    }
    return stmts;
  }

  private parseBlock(stopKeywords: Set<string>): Stmt[] {
    const stmts: Stmt[] = [];
    while (this.peek().type !== 'EOF') {
      if (this.peek().type === 'KEYWORD' && stopKeywords.has(this.peek().value)) {
        break;
      }
      if (this.match('SEMICOLON')) continue;
      stmts.push(this.parseStatement());
    }
    return stmts;
  }

  private parseStatement(): Stmt {
    const tok = this.peek();

    if (tok.type === 'KEYWORD' && tok.value === 'local') {
      this.advance();
      if (this.peek().type === 'KEYWORD' && this.peek().value === 'function') {
        return this.parseFunctionDecl(true);
      }
      const nameTok = this.expect('IDENT');
      // Support `local a, b = ...` or `local a` without initializer
      if (this.match('OP', '=')) {
        const value = this.parseExpression();
        return { kind: 'assign', isLocal: true, name: nameTok.value, value };
      }
      return { kind: 'assign', isLocal: true, name: nameTok.value, value: null };
    }

    if (tok.type === 'KEYWORD' && tok.value === 'function') {
      return this.parseFunctionDecl(false);
    }

    if (tok.type === 'KEYWORD' && tok.value === 'if') {
      return this.parseIfStatement();
    }

    if (tok.type === 'KEYWORD' && tok.value === 'for') {
      return this.parseForStatement();
    }

    if (tok.type === 'KEYWORD' && tok.value === 'while') {
      return this.parseWhileStatement();
    }

    if (tok.type === 'KEYWORD' && tok.value === 'return') {
      this.advance();
      const next = this.peek();
      if (
        next.type === 'EOF' ||
        next.type === 'SEMICOLON' ||
        (next.type === 'KEYWORD' &&
          (next.value === 'end' || next.value === 'else' || next.value === 'elseif'))
      ) {
        return { kind: 'return', value: null };
      }
      return { kind: 'return', value: this.parseExpression() };
    }

    if (tok.type === 'KEYWORD' && tok.value === 'break') {
      this.advance();
      return { kind: 'break' };
    }

    // Assignment: ident = expr
    if (tok.type === 'IDENT' && this.peek(1).type === 'OP' && this.peek(1).value === '=') {
      const nameTok = this.advance();
      this.advance(); // '='
      const value = this.parseExpression();
      return { kind: 'assign', isLocal: false, name: nameTok.value, value };
    }

    const expr = this.parseExpression();
    return { kind: 'expr', expr };
  }

  private parseFunctionDecl(isLocal: boolean): Stmt {
    this.expect('KEYWORD', 'function');
    const nameTok = this.expect('IDENT');
    this.expect('LPAREN');
    const params: string[] = [];
    if (!this.match('RPAREN')) {
      do {
        params.push(this.expect('IDENT').value);
      } while (this.match('COMMA'));
      this.expect('RPAREN');
    }
    const body = this.parseBlock(new Set(['end']));
    this.expect('KEYWORD', 'end');
    return { kind: 'funcDecl', isLocal, name: nameTok.value, params, body };
  }

  private parseForStatement(): Stmt {
    this.expect('KEYWORD', 'for');
    const varTok = this.expect('IDENT');
    this.expect('OP', '=');
    const start = this.parseExpression();
    this.expect('COMMA');
    const stop = this.parseExpression();
    let step: Expr | null = null;
    if (this.match('COMMA')) {
      step = this.parseExpression();
    }
    this.expect('KEYWORD', 'do');
    const body = this.parseBlock(new Set(['end']));
    this.expect('KEYWORD', 'end');
    return { kind: 'forNum', varName: varTok.value, start, stop, step, body };
  }

  private parseWhileStatement(): Stmt {
    this.expect('KEYWORD', 'while');
    const test = this.parseExpression();
    this.expect('KEYWORD', 'do');
    const body = this.parseBlock(new Set(['end']));
    this.expect('KEYWORD', 'end');
    return { kind: 'while', test, body };
  }

  private parseIfStatement(): Stmt {
    this.expect('KEYWORD', 'if');
    const branches: Array<{ test: Expr; body: Stmt[] }> = [];
    const firstTest = this.parseExpression();
    this.expect('KEYWORD', 'then');
    const stopSet = new Set(['elseif', 'else', 'end']);
    const firstBody = this.parseBlock(stopSet);
    branches.push({ test: firstTest, body: firstBody });

    while (this.match('KEYWORD', 'elseif')) {
      const test = this.parseExpression();
      this.expect('KEYWORD', 'then');
      const body = this.parseBlock(stopSet);
      branches.push({ test, body });
    }

    let elseBody: Stmt[] = [];
    if (this.match('KEYWORD', 'else')) {
      elseBody = this.parseBlock(new Set(['end']));
    }
    this.expect('KEYWORD', 'end');

    return { kind: 'if', branches, elseBody };
  }

  private parseExpression(): Expr {
    return this.parseOr();
  }

  private parseOr(): Expr {
    let left = this.parseAnd();
    while (this.match('KEYWORD', 'or')) {
      const right = this.parseAnd();
      left = { kind: 'binary', op: 'or', left, right };
    }
    return left;
  }

  private parseAnd(): Expr {
    let left = this.parseComparison();
    while (this.match('KEYWORD', 'and')) {
      const right = this.parseComparison();
      left = { kind: 'binary', op: 'and', left, right };
    }
    return left;
  }

  private parseComparison(): Expr {
    let left = this.parseConcat();
    while (
      this.peek().type === 'OP' &&
      (this.peek().value === '==' ||
        this.peek().value === '~=' ||
        this.peek().value === '<' ||
        this.peek().value === '<=' ||
        this.peek().value === '>' ||
        this.peek().value === '>=')
    ) {
      const op = this.advance().value;
      const right = this.parseConcat();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseConcat(): Expr {
    let left = this.parseAdditive();
    while (this.match('OP', '..')) {
      const right = this.parseAdditive();
      left = { kind: 'binary', op: '..', left, right };
    }
    return left;
  }

  private parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.peek().type === 'OP' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.advance().value;
      const right = this.parseMultiplicative();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (
      this.peek().type === 'OP' &&
      (this.peek().value === '*' ||
        this.peek().value === '/' ||
        this.peek().value === '%' ||
        this.peek().value === '^')
    ) {
      const op = this.advance().value;
      const right = this.parseUnary();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.match('KEYWORD', 'not')) {
      return { kind: 'unary', op: 'not', expr: this.parseUnary() };
    }
    if (this.match('OP', '-')) {
      return { kind: 'unary', op: '-', expr: this.parseUnary() };
    }
    if (this.match('OP', '#')) {
      return { kind: 'unary', op: '#', expr: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();

    while (true) {
      if (this.match('DOT')) {
        const prop = this.expect('IDENT').value;
        expr = { kind: 'member', object: expr, property: prop };
      } else if (this.match('LBRACKET')) {
        const idx = this.parseExpression();
        this.expect('RBRACKET');
        expr = { kind: 'index', object: expr, index: idx };
      } else if (this.match('COLON')) {
        const method = this.expect('IDENT').value;
        const args = this.parseCallArgs();
        expr = { kind: 'methodCall', object: expr, method, args };
      } else if (this.peek().type === 'LPAREN' || this.peek().type === 'LBRACE') {
        const args = this.parseCallArgs();
        expr = { kind: 'call', callee: expr, args, callId: ++this.callCounter };
      } else {
        break;
      }
    }

    return expr;
  }

  private parseCallArgs(): Expr[] {
    if (this.peek().type === 'LBRACE') {
      return [this.parseTable()];
    }
    this.expect('LPAREN');
    const args: Expr[] = [];
    if (!this.match('RPAREN')) {
      do {
        args.push(this.parseExpression());
      } while (this.match('COMMA'));
      this.expect('RPAREN');
    }
    return args;
  }

  private parseTable(): Expr {
    this.expect('LBRACE');
    const entries: Array<{ key?: string; value: Expr }> = [];

    while (this.peek().type !== 'RBRACE' && this.peek().type !== 'EOF') {
      if (this.peek().type === 'IDENT' && this.peek(1).type === 'OP' && this.peek(1).value === '=') {
        const key = this.advance().value;
        this.advance(); // '='
        const value = this.parseExpression();
        entries.push({ key, value });
      } else {
        const value = this.parseExpression();
        entries.push({ value });
      }
      if (!this.match('COMMA') && !this.match('SEMICOLON')) {
        break;
      }
    }

    this.expect('RBRACE');
    return { kind: 'table', entries };
  }

  private parsePrimary(): Expr {
    const tok = this.peek();

    if (tok.type === 'NUMBER') {
      this.advance();
      return { kind: 'literal', value: Number(tok.value) };
    }
    if (tok.type === 'STRING') {
      this.advance();
      return { kind: 'literal', value: tok.value };
    }
    if (tok.type === 'KEYWORD') {
      if (tok.value === 'true') {
        this.advance();
        return { kind: 'literal', value: true };
      }
      if (tok.value === 'false') {
        this.advance();
        return { kind: 'literal', value: false };
      }
      if (tok.value === 'nil') {
        this.advance();
        return { kind: 'literal', value: null };
      }
    }
    if (tok.type === 'IDENT') {
      this.advance();
      return { kind: 'ident', name: tok.value };
    }
    if (tok.type === 'LBRACE') {
      return this.parseTable();
    }
    if (this.match('LPAREN')) {
      const inner = this.parseExpression();
      this.expect('RPAREN');
      return inner;
    }

    throw new ScriptSyntaxError(
      `Linha ${tok.line}: expressão inválida próximo a "${tok.value || tok.type}".`,
    );
  }
}

// ============================================================================
// Runtime Value & Series Sandbox
// ============================================================================
type RuntimeVal =
  | number
  | string
  | boolean
  | null
  | SeriesHandle
  | Record<string, unknown>
  | RuntimeVal[];

class SeriesHandle {
  public values: Array<RuntimeVal>;
  constructor(initial: Array<RuntimeVal> = []) {
    this.values = initial;
  }
  public getAt(barIdx: number, lookback = 0): RuntimeVal {
    const idx = barIdx - lookback;
    if (idx < 0 || idx >= this.values.length) return null;
    const v = this.values[idx];
    return v === undefined ? null : v;
  }
  public setAt(barIdx: number, val: RuntimeVal): void {
    this.values[barIdx] = val;
  }
}

function isTruthy(val: RuntimeVal): boolean {
  return val !== false && val !== null && val !== undefined;
}

function toNum(val: RuntimeVal): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  return null;
}

function resolveVal(val: RuntimeVal, barIdx: number): RuntimeVal {
  if (val instanceof SeriesHandle) {
    return val.getAt(barIdx, 0);
  }
  return val;
}

function classifyShape(name: string, text: string): {
  kind: 'signal' | 'pattern' | 'result';
  direction?: SignalDirection;
} {
  const combined = `${name} ${text}`.toUpperCase();
  if (/\b(WIN|LOSS|EMP|EMPATE)\b/.test(combined)) {
    return { kind: 'result' };
  }
  if (/\b(ENGOLFO|MARTELO|ESTRELA|PINBAR|DOJI|HARAMI)\b/.test(combined)) {
    return { kind: 'pattern' };
  }
  if (/\b(CALL|COMPRA|BUY|UP)\b/.test(combined)) {
    return { kind: 'signal', direction: 'CALL' };
  }
  if (/\b(PUT|VENDA|SELL|DOWN)\b/.test(combined)) {
    return { kind: 'signal', direction: 'PUT' };
  }
  return { kind: 'pattern' };
}

const BUILTIN_ENUMS: Record<string, Record<string, string | number>> = {
  input: {
    integer: 'integer',
    double: 'double',
    boolean: 'boolean',
    string_selection: 'string_selection',
    color: 'color',
    line_width: 'line_width',
  },
  shape_style: {
    arrowup: 'arrowup',
    arrowdown: 'arrowdown',
    triangleup: 'triangleup',
    triangledown: 'triangledown',
    circle: 'circle',
    cross: 'cross',
    square: 'square',
    diamond: 'diamond',
    flag: 'flag',
  },
  shape_size: {
    auto: 'auto',
    tiny: 'tiny',
    small: 'small',
    normal: 'normal',
    large: 'large',
    huge: 'huge',
  },
  shape_location: {
    abovebar: 'abovebar',
    belowbar: 'belowbar',
    top: 'top',
    bottom: 'bottom',
    absolute: 'absolute',
  },
};

export function evaluateQuadCodeScript(
  source: string,
  candles: Candle[],
): ScriptEvaluationResult {
  if (!source || !source.trim()) {
    return {
      ok: false,
      error: 'O código do script está vazio.',
      instrumentName: 'Script QuadCode',
      shortName: 'SCRIPT',
      inputCount: 0,
      latestSignal: null,
      latestSignalName: null,
      latestSignalBarIndex: null,
      plots: [],
      shapes: [],
      summary: {
        barsEvaluated: 0,
        totalCalls: 0,
        totalPuts: 0,
        wins: 0,
        losses: 0,
        ties: 0,
        latestPattern: null,
      },
    };
  }

  if (source.length > MAX_SCRIPT_CHARS) {
    return {
      ok: false,
      error: `Script excede o limite de segurança de ${MAX_SCRIPT_CHARS} caracteres.`,
      instrumentName: 'Script QuadCode',
      shortName: 'SCRIPT',
      inputCount: 0,
      latestSignal: null,
      latestSignalName: null,
      latestSignalBarIndex: null,
      plots: [],
      shapes: [],
      summary: {
        barsEvaluated: 0,
        totalCalls: 0,
        totalPuts: 0,
        wins: 0,
        losses: 0,
        ties: 0,
        latestPattern: null,
      },
    };
  }

  let ast: Stmt[];
  try {
    const tokens = tokenize(source);
    const parser = new Parser(tokens);
    ast = parser.parseProgram();
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Erro de sintaxe ao interpretar script QuadCode.',
      instrumentName: 'Script QuadCode',
      shortName: 'SCRIPT',
      inputCount: 0,
      latestSignal: null,
      latestSignalName: null,
      latestSignalBarIndex: null,
      plots: [],
      shapes: [],
      summary: {
        barsEvaluated: 0,
        totalCalls: 0,
        totalPuts: 0,
        wins: 0,
        losses: 0,
        ties: 0,
        latestPattern: null,
      },
    };
  }

  const barCount = candles.length;
  let instrumentName = 'Script QuadCode';
  let shortName = 'SCRIPT';
  let inputCount = 0;

  // Built-in OHLCV & True Range / Time series
  const openSeries = new SeriesHandle(candles.map((c) => c.open));
  const highSeries = new SeriesHandle(candles.map((c) => c.high));
  const lowSeries = new SeriesHandle(candles.map((c) => c.low));
  const closeSeries = new SeriesHandle(candles.map((c) => c.close));
  const volumeSeries = new SeriesHandle(candles.map((c) => (typeof c.volume === 'number' ? c.volume : null)));
  const hl2Series = new SeriesHandle(candles.map((c) => (c.high + c.low) / 2));
  const hlc3Series = new SeriesHandle(candles.map((c) => (c.high + c.low + c.close) / 3));
  const ohlc4Series = new SeriesHandle(candles.map((c) => (c.open + c.high + c.low + c.close) / 4));
  const trSeries = new SeriesHandle(
    candles.map((c, idx) => {
      const hl = c.high - c.low;
      if (idx === 0) return hl;
      const prevClose = candles[idx - 1].close;
      return Math.max(hl, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
    }),
  );
  const timeSeries = new SeriesHandle(candles.map((c) => c.to));

  // Global variable series storage (every top-level var stores per-bar history so var[1] works!)
  const globalSeries = new Map<string, SeriesHandle>();
  // Top-level local series storage so `local x = ...; x[1]` ALSO works faithfully across bars!
  const topLocalSeries = new Map<string, SeriesHandle>();
  // User-defined Lua functions
  const userFunctions = new Map<string, { params: string[]; body: Stmt[] }>();
  // Persistent state per callId for stateful indicator functions (ema, sma, rma, rsi, stdev, highest, lowest, make_series, etc.)
  const callState = new Map<number, Record<string, unknown>>();
  const plotMap = new Map<string, ScriptPlotLine>();
  const shapes: ScriptShapeEvent[] = [];

  let stepCount = 0;

  const ensureStepBudget = () => {
    stepCount += 1;
    if (stepCount > MAX_EXECUTION_STEPS) {
      throw new Error('Limite máximo de passos de execução atingido no sandbox.');
    }
  };

  // Helper to get/compute indicator state per bar
  const evalIndicator = (
    fnName: string,
    callId: number,
    args: RuntimeVal[],
    barIdx: number,
  ): RuntimeVal => {
    const rawSeriesArg = args[0];
    const currentVal = toNum(resolveVal(rawSeriesArg, barIdx));
    const period = Math.max(1, Math.floor(toNum(resolveVal(args[1] ?? 1, barIdx)) ?? 1));

    let st = callState.get(callId);
    if (!st) {
      st = {
        history: [] as Array<number | null>,
        out: new SeriesHandle([]),
        emaPrev: null as number | null,
        emaSum: 0,
        emaCount: 0,
        rmaPrev: null as number | null,
        rmaSum: 0,
        rmaCount: 0,
        rsiPrevSrc: null as number | null,
        rsiAvgGain: null as number | null,
        rsiAvgLoss: null as number | null,
        rsiGainSum: 0,
        rsiLossSum: 0,
        rsiCount: 0,
      };
      callState.set(callId, st);
    }

    const history = st.history as Array<number | null>;
    const out = st.out as SeriesHandle;
    history[barIdx] = currentVal;

    if (fnName === 'ema') {
      if (currentVal !== null) {
        if (st.emaPrev === null) {
          st.emaSum = (st.emaSum as number) + currentVal;
          st.emaCount = (st.emaCount as number) + 1;
          if ((st.emaCount as number) === period) {
            st.emaPrev = (st.emaSum as number) / period;
          }
        } else {
          const k = 2 / (period + 1);
          st.emaPrev = currentVal * k + (st.emaPrev as number) * (1 - k);
        }
      }
      out.setAt(barIdx, st.emaPrev as number | null);
      return out;
    }

    if (fnName === 'rma') {
      if (currentVal !== null) {
        if (st.rmaPrev === null) {
          st.rmaSum = (st.rmaSum as number) + currentVal;
          st.rmaCount = (st.rmaCount as number) + 1;
          if ((st.rmaCount as number) === period) {
            st.rmaPrev = (st.rmaSum as number) / period;
          }
        } else {
          const alpha = 1 / period;
          st.rmaPrev = alpha * currentVal + (1 - alpha) * (st.rmaPrev as number);
        }
      }
      out.setAt(barIdx, st.rmaPrev as number | null);
      return out;
    }

    if (fnName === 'sma') {
      if (barIdx + 1 < period) {
        out.setAt(barIdx, null);
        return out;
      }
      let sum = 0;
      let valid = 0;
      for (let k = barIdx - period + 1; k <= barIdx; k++) {
        const v = history[k];
        if (v !== null && v !== undefined) {
          sum += v;
          valid += 1;
        }
      }
      out.setAt(barIdx, valid === period ? sum / period : null);
      return out;
    }

    if (fnName === 'stdev') {
      if (barIdx + 1 < period) {
        out.setAt(barIdx, null);
        return out;
      }
      let sum = 0;
      let valid = 0;
      for (let k = barIdx - period + 1; k <= barIdx; k++) {
        const v = history[k];
        if (v !== null && v !== undefined) {
          sum += v;
          valid += 1;
        }
      }
      if (valid < period) {
        out.setAt(barIdx, null);
        return out;
      }
      const mean = sum / period;
      let sqSum = 0;
      for (let k = barIdx - period + 1; k <= barIdx; k++) {
        const d = (history[k] as number) - mean;
        sqSum += d * d;
      }
      out.setAt(barIdx, Math.sqrt(sqSum / period));
      return out;
    }

    if (fnName === 'highest') {
      if (barIdx + 1 < period) {
        out.setAt(barIdx, null);
        return out;
      }
      let best = -Infinity;
      let found = false;
      for (let k = barIdx - period + 1; k <= barIdx; k++) {
        const v = history[k];
        if (v !== null && v !== undefined) {
          if (v > best) best = v;
          found = true;
        }
      }
      out.setAt(barIdx, found ? best : null);
      return out;
    }

    if (fnName === 'lowest') {
      if (barIdx + 1 < period) {
        out.setAt(barIdx, null);
        return out;
      }
      let best = Infinity;
      let found = false;
      for (let k = barIdx - period + 1; k <= barIdx; k++) {
        const v = history[k];
        if (v !== null && v !== undefined) {
          if (v < best) best = v;
          found = true;
        }
      }
      out.setAt(barIdx, found ? best : null);
      return out;
    }

    if (fnName === 'rsi') {
      let result: number | null = null;
      if (currentVal !== null) {
        if (st.rsiPrevSrc !== null) {
          const delta = currentVal - (st.rsiPrevSrc as number);
          const gain = delta > 0 ? delta : 0;
          const loss = delta < 0 ? -delta : 0;

          if (st.rsiAvgGain === null) {
            st.rsiGainSum = (st.rsiGainSum as number) + gain;
            st.rsiLossSum = (st.rsiLossSum as number) + loss;
            st.rsiCount = (st.rsiCount as number) + 1;
            if ((st.rsiCount as number) === period) {
              st.rsiAvgGain = (st.rsiGainSum as number) / period;
              st.rsiAvgLoss = (st.rsiLossSum as number) / period;
            }
          } else {
            st.rsiAvgGain = ((st.rsiAvgGain as number) * (period - 1) + gain) / period;
            st.rsiAvgLoss = ((st.rsiAvgLoss as number) * (period - 1) + loss) / period;
          }

          if (st.rsiAvgGain !== null && st.rsiAvgLoss !== null) {
            const ag = st.rsiAvgGain as number;
            const al = st.rsiAvgLoss as number;
            if (al === 0) result = ag === 0 ? 50 : 100;
            else {
              const rs = ag / al;
              result = 100 - 100 / (1 + rs);
            }
          }
        }
        st.rsiPrevSrc = currentVal;
      }
      out.setAt(barIdx, result);
      return out;
    }

    if (fnName === 'ssma') {
      if (currentVal !== null) {
        if (st.rmaPrev === null) {
          st.rmaSum = (st.rmaSum as number) + currentVal;
          st.rmaCount = (st.rmaCount as number) + 1;
          if ((st.rmaCount as number) === period) {
            st.rmaPrev = (st.rmaSum as number) / period;
          }
        } else {
          st.rmaPrev = ((st.rmaPrev as number) * (period - 1) + currentVal) / period;
        }
      }
      out.setAt(barIdx, st.rmaPrev as number | null);
      return out;
    }

    if (fnName === 'wma') {
      if (barIdx + 1 < period) {
        out.setAt(barIdx, null);
        return out;
      }
      let weightedSum = 0;
      let weightTotal = 0;
      let valid = 0;
      for (let k = 0; k < period; k++) {
        const v = history[barIdx - period + 1 + k];
        if (v !== null && v !== undefined) {
          const w = k + 1;
          weightedSum += v * w;
          weightTotal += w;
          valid += 1;
        }
      }
      out.setAt(barIdx, valid === period && weightTotal > 0 ? weightedSum / weightTotal : null);
      return out;
    }

    if (fnName === 'sum') {
      if (barIdx + 1 < period) {
        out.setAt(barIdx, null);
        return out;
      }
      let total = 0;
      let valid = 0;
      for (let k = barIdx - period + 1; k <= barIdx; k++) {
        const v = history[k];
        if (v !== null && v !== undefined) {
          total += v;
          valid += 1;
        }
      }
      out.setAt(barIdx, valid === period ? total : null);
      return out;
    }

    if (fnName === 'change') {
      const prevVal = barIdx >= period ? history[barIdx - period] : null;
      out.setAt(
        barIdx,
        currentVal !== null && prevVal !== null && prevVal !== undefined ? currentVal - prevVal : null,
      );
      return out;
    }

    if (fnName === 'rising' || fnName === 'falling') {
      if (barIdx < period || currentVal === null) {
        out.setAt(barIdx, false);
        return out;
      }
      let ok = true;
      for (let k = barIdx - period; k < barIdx; k++) {
        const v = history[k];
        if (v === null || v === undefined) {
          ok = false;
          break;
        }
        if (fnName === 'rising' ? !(currentVal > v) : !(currentVal < v)) {
          ok = false;
          break;
        }
      }
      out.setAt(barIdx, ok);
      return out;
    }

    if (fnName === 'fixnan') {
      if (currentVal !== null) {
        st.emaPrev = currentVal;
      }
      out.setAt(barIdx, (st.emaPrev as number | null) ?? null);
      return out;
    }

    return null;
  };

  try {
    for (let barIdx = 0; barIdx < barCount; barIdx++) {
      const localScopes: Array<Map<string, RuntimeVal>> = [new Map<string, RuntimeVal>()];

      const lookupIdent = (name: string): RuntimeVal => {
        for (let s = localScopes.length - 1; s >= 0; s--) {
          if (localScopes[s].has(name)) return localScopes[s].get(name)!;
        }
        if (topLocalSeries.has(name)) return topLocalSeries.get(name)!;
        const series = globalSeries.get(name);
        if (series) return series;
        if (name === 'open') return openSeries;
        if (name === 'high') return highSeries;
        if (name === 'low') return lowSeries;
        if (name === 'close') return closeSeries;
        if (name === 'volume') return volumeSeries;
        if (name === 'hl2') return hl2Series;
        if (name === 'hlc3') return hlc3Series;
        if (name === 'ohlc4') return ohlc4Series;
        if (name === 'tr') return trSeries;
        if (name === 'time' || name === 'open_time' || name === 'close_time') return timeSeries;
        if (name === 'bar_index') return barIdx;
        if (name === 'is_last_bar') return barIdx === barCount - 1;
        if (name === 'is_first_bar') return barIdx === 0;
        if (BUILTIN_ENUMS[name]) return BUILTIN_ENUMS[name];
        if (name === 'math') {
          return {
            abs: (x: number) => Math.abs(x),
            max: (...xs: number[]) => Math.max(...xs),
            min: (...xs: number[]) => Math.min(...xs),
            sqrt: (x: number) => Math.sqrt(x),
            floor: (x: number) => Math.floor(x),
            ceil: (x: number) => Math.ceil(x),
            round: (x: number) => Math.round(x),
            log: (x: number) => Math.log(x),
            exp: (x: number) => Math.exp(x),
            pow: (a: number, b: number) => Math.pow(a, b),
          };
        }
        return null;
      };

      const evalExpr = (expr: Expr): RuntimeVal => {
        ensureStepBudget();

        switch (expr.kind) {
          case 'literal':
            return expr.value;

          case 'ident':
            return lookupIdent(expr.name);

          case 'table': {
            const obj: Record<string, RuntimeVal> = {};
            let arrIdx = 1;
            for (const entry of expr.entries) {
              const val = resolveVal(evalExpr(entry.value), barIdx);
              if (entry.key !== undefined) {
                obj[entry.key] = val;
              } else {
                obj[String(arrIdx++)] = val;
              }
            }
            return obj;
          }

          case 'unary': {
            const v = resolveVal(evalExpr(expr.expr), barIdx);
            if (expr.op === 'not') return !isTruthy(v);
            if (expr.op === '-') {
              const n = toNum(v);
              return n === null ? null : -n;
            }
            if (expr.op === '#') {
              if (typeof v === 'string') return v.length;
              if (Array.isArray(v)) return v.length;
              if (v && typeof v === 'object') return Object.keys(v).length;
              return 0;
            }
            return null;
          }

          case 'binary': {
            if (expr.op === 'and') {
              const l = resolveVal(evalExpr(expr.left), barIdx);
              if (!isTruthy(l)) return l;
              return resolveVal(evalExpr(expr.right), barIdx);
            }
            if (expr.op === 'or') {
              const l = resolveVal(evalExpr(expr.left), barIdx);
              if (isTruthy(l)) return l;
              return resolveVal(evalExpr(expr.right), barIdx);
            }

            const l = resolveVal(evalExpr(expr.left), barIdx);
            const r = resolveVal(evalExpr(expr.right), barIdx);

            if (expr.op === '==') return l === r;
            if (expr.op === '~=') return l !== r;
            if (expr.op === '..') return `${l ?? ''}${r ?? ''}`;

            const ln = toNum(l);
            const rn = toNum(r);
            if (ln === null || rn === null) {
              if (
                expr.op === '<' ||
                expr.op === '<=' ||
                expr.op === '>' ||
                expr.op === '>='
              ) {
                return false;
              }
              return null;
            }

            switch (expr.op) {
              case '+':
                return ln + rn;
              case '-':
                return ln - rn;
              case '*':
                return ln * rn;
              case '/':
                return rn === 0 ? null : ln / rn;
              case '%':
                return rn === 0 ? null : ln % rn;
              case '^':
                return Math.pow(ln, rn);
              case '<':
                return ln < rn;
              case '<=':
                return ln <= rn;
              case '>':
                return ln > rn;
              case '>=':
                return ln >= rn;
              default:
                return null;
            }
          }

          case 'member': {
            const obj = evalExpr(expr.object);
            if (obj && typeof obj === 'object' && !(obj instanceof SeriesHandle)) {
              return (obj as Record<string, RuntimeVal>)[expr.property] ?? null;
            }
            return null;
          }

          case 'index': {
            const target = evalExpr(expr.object);
            const idxVal = resolveVal(evalExpr(expr.index), barIdx);
            const lookback = toNum(idxVal);
            if (target instanceof SeriesHandle && lookback !== null) {
              return target.getAt(barIdx, Math.max(0, Math.floor(lookback)));
            }
            if (target && typeof target === 'object' && idxVal !== null) {
              return (target as Record<string, RuntimeVal>)[String(idxVal)] ?? null;
            }
            return null;
          }

          case 'methodCall': {
            const target = evalExpr(expr.object);
            const evalArgs = expr.args.map((a) => resolveVal(evalExpr(a), barIdx));
            if (target instanceof SeriesHandle && expr.method === 'set') {
              target.setAt(barIdx, evalArgs[0] ?? null);
              return null;
            }
            return null;
          }

          case 'call': {
            // Check named built-in functions
            if (expr.callee.kind === 'ident') {
              const fn = expr.callee.name;

              if (fn === 'instrument') {
                if (barIdx === 0 && expr.args[0]) {
                  const meta = evalExpr(expr.args[0]) as Record<string, RuntimeVal> | null;
                  if (meta && typeof meta === 'object') {
                    if (typeof meta.name === 'string' && meta.name.trim()) {
                      instrumentName = meta.name.trim();
                    }
                    if (typeof meta.short_name === 'string' && meta.short_name.trim()) {
                      shortName = meta.short_name.trim();
                    } else {
                      shortName = instrumentName.slice(0, 18).toUpperCase();
                    }
                  }
                }
                return null;
              }

              if (fn === 'input_group') {
                if (expr.args[0] && expr.args[0].kind === 'table') {
                  for (const entry of expr.args[0].entries) {
                    const val = resolveVal(evalExpr(entry.value), barIdx);
                    if (entry.key) {
                      if (barIdx === 0) inputCount += 1;
                      let ser = globalSeries.get(entry.key);
                      if (!ser) {
                        ser = new SeriesHandle([]);
                        globalSeries.set(entry.key, ser);
                      }
                      ser.setAt(barIdx, val);
                    }
                  }
                }
                return null;
              }

              if (fn === 'input') {
                // input(defaultVal, title, type, ...) -> returns defaultVal
                return expr.args[0] ? resolveVal(evalExpr(expr.args[0]), barIdx) : null;
              }

              if (fn === 'make_series') {
                let st = callState.get(expr.callId);
                if (!st) {
                  st = { series: new SeriesHandle([]) };
                  callState.set(expr.callId, st);
                }
                return st.series as SeriesHandle;
              }

              if (
                fn === 'ema' ||
                fn === 'sma' ||
                fn === 'rma' ||
                fn === 'ssma' ||
                fn === 'wma' ||
                fn === 'stdev' ||
                fn === 'rsi' ||
                fn === 'highest' ||
                fn === 'lowest' ||
                fn === 'sum' ||
                fn === 'change' ||
                fn === 'rising' ||
                fn === 'falling' ||
                fn === 'fixnan'
              ) {
                const evalArgs = expr.args.map((a) => evalExpr(a));
                return evalIndicator(fn, expr.callId, evalArgs, barIdx);
              }

              if (fn === 'atr') {
                const periodArg = expr.args[0] ? evalExpr(expr.args[0]) : 14;
                return evalIndicator('rma', expr.callId, [trSeries, periodArg], barIdx);
              }

              if (fn === 'nz') {
                const v = resolveVal(evalExpr(expr.args[0]), barIdx);
                if (v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v))) {
                  return expr.args[1] ? resolveVal(evalExpr(expr.args[1]), barIdx) : 0;
                }
                return v;
              }

              if (fn === 'na') {
                const v = resolveVal(evalExpr(expr.args[0]), barIdx);
                return v === null || v === undefined || (typeof v === 'number' && Number.isNaN(v));
              }

              if (fn === 'crossover' || fn === 'crossunder' || fn === 'cross') {
                const aRaw = evalExpr(expr.args[0]);
                const bRaw = evalExpr(expr.args[1]);
                const aNow = toNum(resolveVal(aRaw, barIdx));
                const bNow = toNum(resolveVal(bRaw, barIdx));
                const aPrev = toNum(aRaw instanceof SeriesHandle ? aRaw.getAt(barIdx, 1) : aRaw);
                const bPrev = toNum(bRaw instanceof SeriesHandle ? bRaw.getAt(barIdx, 1) : bRaw);
                if (aNow === null || bNow === null || aPrev === null || bPrev === null) {
                  return false;
                }
                const crossedUp = aNow > bNow && aPrev <= bPrev;
                const crossedDown = aNow < bNow && aPrev >= bPrev;
                if (fn === 'crossover') return crossedUp;
                if (fn === 'crossunder') return crossedDown;
                return crossedUp || crossedDown;
              }

              if (fn === 'barssince') {
                const cond = isTruthy(resolveVal(evalExpr(expr.args[0]), barIdx));
                let st = callState.get(expr.callId);
                if (!st) {
                  st = { lastTrueBar: null as number | null };
                  callState.set(expr.callId, st);
                }
                if (cond) st.lastTrueBar = barIdx;
                return st.lastTrueBar === null ? null : barIdx - (st.lastTrueBar as number);
              }

              if (fn === 'valuewhen') {
                const cond = isTruthy(resolveVal(evalExpr(expr.args[0]), barIdx));
                const src = resolveVal(evalExpr(expr.args[1]), barIdx);
                const occ = Math.max(
                  0,
                  Math.floor(toNum(expr.args[2] ? resolveVal(evalExpr(expr.args[2]), barIdx) : 0) ?? 0),
                );
                let st = callState.get(expr.callId);
                if (!st) {
                  st = { matches: [] as RuntimeVal[] };
                  callState.set(expr.callId, st);
                }
                const matches = st.matches as RuntimeVal[];
                if (cond) matches.push(src);
                const idx = matches.length - 1 - occ;
                return idx >= 0 ? matches[idx] : null;
              }

              if (fn === 'iff') {
                const cond = resolveVal(evalExpr(expr.args[0]), barIdx);
                return isTruthy(cond)
                  ? resolveVal(evalExpr(expr.args[1]), barIdx)
                  : expr.args[2]
                    ? resolveVal(evalExpr(expr.args[2]), barIdx)
                    : null;
              }

              if (fn === 'abs') {
                const n = toNum(resolveVal(evalExpr(expr.args[0]), barIdx));
                return n === null ? null : Math.abs(n);
              }

              if (fn === 'round') {
                const n = toNum(resolveVal(evalExpr(expr.args[0]), barIdx));
                return n === null ? null : Math.round(n);
              }

              if (fn === 'tostring') {
                const v = resolveVal(evalExpr(expr.args[0]), barIdx);
                return v === null || v === undefined ? 'nil' : String(v);
              }

              if (fn === 'tonumber') {
                const v = resolveVal(evalExpr(expr.args[0]), barIdx);
                const n = Number(v);
                return Number.isFinite(n) ? n : null;
              }

              if (fn === 'max') {
                const nums = expr.args
                  .map((a) => toNum(resolveVal(evalExpr(a), barIdx)))
                  .filter((n): n is number => n !== null);
                return nums.length > 0 ? Math.max(...nums) : null;
              }

              if (fn === 'min') {
                const nums = expr.args
                  .map((a) => toNum(resolveVal(evalExpr(a), barIdx)))
                  .filter((n): n is number => n !== null);
                return nums.length > 0 ? Math.min(...nums) : null;
              }

              if (fn === 'rgba' || fn === 'rgb') {
                const r = toNum(resolveVal(evalExpr(expr.args[0]), barIdx)) ?? 255;
                const g = toNum(resolveVal(evalExpr(expr.args[1]), barIdx)) ?? 255;
                const b = toNum(resolveVal(evalExpr(expr.args[2]), barIdx)) ?? 255;
                const a = expr.args[3] ? toNum(resolveVal(evalExpr(expr.args[3]), barIdx)) ?? 1 : 1;
                return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
              }

              if (fn === 'plot') {
                const val = toNum(resolveVal(evalExpr(expr.args[0]), barIdx));
                const nameVal = expr.args[1]
                  ? String(resolveVal(evalExpr(expr.args[1]), barIdx) ?? `Plot ${expr.callId}`)
                  : `Plot ${expr.callId}`;
                const colorVal = expr.args[2]
                  ? String(resolveVal(evalExpr(expr.args[2]), barIdx) ?? '#00E5FF')
                  : '#00E5FF';
                const widthVal = expr.args[3]
                  ? toNum(resolveVal(evalExpr(expr.args[3]), barIdx)) ?? 1.5
                  : 1.5;

                let line = plotMap.get(nameVal);
                if (!line) {
                  line = {
                    name: nameVal,
                    color: colorVal,
                    width: widthVal,
                    values: new Array<number | null>(barCount).fill(null),
                  };
                  plotMap.set(nameVal, line);
                }
                line.values[barIdx] = val;
                return null;
              }

              if (
                fn === 'fill' ||
                fn === 'hline' ||
                fn === 'drop_plot_value' ||
                fn === 'plot_candle' ||
                fn === 'rect' ||
                fn === 'advise' ||
                fn === 'print' ||
                fn === 'plot_area'
              ) {
                return null;
              }

              if (fn === 'security') {
                // Safe fallback: return current chart OHLCV table if script calls security(...)
                return {
                  open: openSeries,
                  high: highSeries,
                  low: lowSeries,
                  close: closeSeries,
                  volume: volumeSeries,
                };
              }

              if (fn === 'plot_shape') {
                let cond: RuntimeVal = null;
                let shapeName = '';
                let colorVal = '#00FF88';
                let locRaw = '';
                let offsetVal = 0;
                let textVal = '';

                // Support both positional plot_shape(cond, name, style, size, color, location, offset, text, text_color)
                // and named table syntax plot_shape { series = ..., name = ..., color = ..., location = ..., offset = ..., text = ... }
                if (expr.args.length === 1 && expr.args[0].kind === 'table') {
                  const tbl = evalExpr(expr.args[0]) as Record<string, RuntimeVal> | null;
                  if (tbl && typeof tbl === 'object') {
                    cond = resolveVal(tbl.series ?? tbl['1'] ?? null, barIdx);
                    shapeName = String(tbl.name ?? tbl.title ?? tbl['2'] ?? '');
                    colorVal = String(tbl.color ?? tbl['5'] ?? '#00FF88');
                    locRaw = String(tbl.location ?? tbl['6'] ?? '').toLowerCase();
                    offsetVal = toNum(tbl.offset ?? tbl['7'] ?? 0) ?? 0;
                    textVal = String(tbl.text ?? tbl['8'] ?? shapeName);
                  }
                } else {
                  cond = expr.args[0] ? resolveVal(evalExpr(expr.args[0]), barIdx) : null;
                  if (isTruthy(cond)) {
                    shapeName = expr.args[1]
                      ? String(resolveVal(evalExpr(expr.args[1]), barIdx) ?? '')
                      : '';
                    colorVal = expr.args[4]
                      ? String(resolveVal(evalExpr(expr.args[4]), barIdx) ?? '#00FF88')
                      : '#00FF88';
                    locRaw = expr.args[5]
                      ? String(resolveVal(evalExpr(expr.args[5]), barIdx) ?? '').toLowerCase()
                      : '';
                    offsetVal = expr.args[6]
                      ? toNum(resolveVal(evalExpr(expr.args[6]), barIdx)) ?? 0
                      : 0;
                    textVal = expr.args[7]
                      ? String(resolveVal(evalExpr(expr.args[7]), barIdx) ?? shapeName)
                      : shapeName;
                  }
                }

                if (isTruthy(cond)) {
                  const location: 'abovebar' | 'belowbar' | undefined =
                    locRaw === 'abovebar' || locRaw === 'top'
                      ? 'abovebar'
                      : locRaw === 'belowbar' || locRaw === 'bottom'
                        ? 'belowbar'
                        : undefined;

                  const effectiveBar = Math.max(0, Math.min(barCount - 1, barIdx + Math.trunc(offsetVal)));
                  const classified = classifyShape(shapeName, textVal);

                  shapes.push({
                    barIndex: effectiveBar,
                    triggerBarIndex: barIdx,
                    candleTo: candles[effectiveBar]?.to,
                    name: shapeName || textVal,
                    text: textVal || shapeName,
                    direction: classified.direction,
                    kind: classified.kind,
                    color: colorVal,
                    location,
                  });
                }
                return null;
              }

              // User-defined Lua function invocation
              const userFn = userFunctions.get(fn);
              if (userFn) {
                const argVals = expr.args.map((a) => evalExpr(a));
                const fnScope = new Map<string, RuntimeVal>();
                for (let p = 0; p < userFn.params.length; p++) {
                  fnScope.set(userFn.params[p], argVals[p] ?? null);
                }
                localScopes.push(fnScope);
                let retVal: RuntimeVal = null;
                try {
                  const flow = execStmts(userFn.body, true);
                  if (flow.returned) retVal = flow.value;
                } finally {
                  localScopes.pop();
                }
                return retVal;
              }
            }

            // Member function call (e.g. math.abs, math.max)
            const calleeVal = evalExpr(expr.callee);
            if (typeof calleeVal === 'function') {
              const args = expr.args.map((a) => resolveVal(evalExpr(a), barIdx));
              const res = (calleeVal as (...xs: unknown[]) => unknown)(...args);
              return typeof res === 'number' && Number.isFinite(res) ? res : null;
            }
            return null;
          }
        }
      };

      const execStmts = (
        stmts: Stmt[],
        inFunction = false,
      ): { returned: boolean; broke: boolean; value: RuntimeVal } => {
        for (const stmt of stmts) {
          ensureStepBudget();
          if (stmt.kind === 'assign') {
            const rawVal = stmt.value ? evalExpr(stmt.value) : null;
            if (stmt.isLocal) {
              if (inFunction) {
                localScopes[localScopes.length - 1].set(stmt.name, rawVal);
              } else if (rawVal instanceof SeriesHandle) {
                topLocalSeries.set(stmt.name, rawVal);
              } else {
                let ser = topLocalSeries.get(stmt.name);
                if (!ser) {
                  ser = new SeriesHandle([]);
                  topLocalSeries.set(stmt.name, ser);
                }
                ser.setAt(barIdx, rawVal);
              }
            } else if (rawVal instanceof SeriesHandle) {
              globalSeries.set(stmt.name, rawVal);
            } else {
              let ser = globalSeries.get(stmt.name);
              if (!ser) {
                ser = new SeriesHandle([]);
                globalSeries.set(stmt.name, ser);
              }
              ser.setAt(barIdx, rawVal);
            }
          } else if (stmt.kind === 'funcDecl') {
            userFunctions.set(stmt.name, { params: stmt.params, body: stmt.body });
          } else if (stmt.kind === 'expr') {
            evalExpr(stmt.expr);
          } else if (stmt.kind === 'return') {
            const val = stmt.value ? resolveVal(evalExpr(stmt.value), barIdx) : null;
            return { returned: true, broke: false, value: val };
          } else if (stmt.kind === 'break') {
            return { returned: false, broke: true, value: null };
          } else if (stmt.kind === 'if') {
            let executed = false;
            for (const br of stmt.branches) {
              const testVal = resolveVal(evalExpr(br.test), barIdx);
              if (isTruthy(testVal)) {
                const flow = execStmts(br.body, inFunction);
                if (flow.returned || flow.broke) return flow;
                executed = true;
                break;
              }
            }
            if (!executed && stmt.elseBody.length > 0) {
              const flow = execStmts(stmt.elseBody, inFunction);
              if (flow.returned || flow.broke) return flow;
            }
          } else if (stmt.kind === 'forNum') {
            const startN = toNum(resolveVal(evalExpr(stmt.start), barIdx));
            const stopN = toNum(resolveVal(evalExpr(stmt.stop), barIdx));
            const stepN = stmt.step ? toNum(resolveVal(evalExpr(stmt.step), barIdx)) ?? 1 : 1;
            if (startN !== null && stopN !== null && stepN !== 0) {
              const loopScope = new Map<string, RuntimeVal>();
              localScopes.push(loopScope);
              let iters = 0;
              try {
                for (
                  let v = startN;
                  stepN > 0 ? v <= stopN : v >= stopN;
                  v += stepN
                ) {
                  if (++iters > 500) break;
                  loopScope.set(stmt.varName, v);
                  const flow = execStmts(stmt.body, inFunction);
                  if (flow.returned) return flow;
                  if (flow.broke) break;
                }
              } finally {
                localScopes.pop();
              }
            }
          } else if (stmt.kind === 'while') {
            let iters = 0;
            while (iters < 500 && isTruthy(resolveVal(evalExpr(stmt.test), barIdx))) {
              iters += 1;
              const flow = execStmts(stmt.body, inFunction);
              if (flow.returned) return flow;
              if (flow.broke) break;
            }
          }
        }
        return { returned: false, broke: false, value: null };
      };

      execStmts(ast, false);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Erro ao executar script QuadCode.',
      instrumentName,
      shortName,
      inputCount,
      latestSignal: null,
      latestSignalName: null,
      latestSignalBarIndex: null,
      plots: Array.from(plotMap.values()),
      shapes,
      summary: {
        barsEvaluated: barCount,
        totalCalls: 0,
        totalPuts: 0,
        wins: 0,
        losses: 0,
        ties: 0,
        latestPattern: null,
      },
    };
  }

  let totalCalls = 0;
  let totalPuts = 0;
  let wins = 0;
  let losses = 0;
  let ties = 0;
  let latestSignal: SignalDirection | null = null;
  let latestSignalName: string | null = null;
  let latestSignalBarIndex: number | null = null;
  let latestSignalTriggerBarIndex: number | null = null;
  let latestPattern: string | null = null;

  for (const sh of shapes) {
    if (sh.kind === 'signal' && sh.direction) {
      if (sh.direction === 'CALL') totalCalls += 1;
      else totalPuts += 1;
      const trigIdx = sh.triggerBarIndex ?? sh.barIndex;
      if (
        latestSignalTriggerBarIndex === null ||
        trigIdx >= latestSignalTriggerBarIndex
      ) {
        latestSignal = sh.direction;
        latestSignalName = sh.text || sh.name;
        latestSignalBarIndex = sh.barIndex;
        latestSignalTriggerBarIndex = trigIdx;
      }
    } else if (sh.kind === 'result') {
      const upper = `${sh.name} ${sh.text}`.toUpperCase();
      if (upper.includes('WIN')) wins += 1;
      else if (upper.includes('LOSS')) losses += 1;
      else ties += 1;
    } else if (sh.kind === 'pattern') {
      latestPattern = sh.text || sh.name;
    }
  }

  return {
    ok: true,
    instrumentName,
    shortName,
    inputCount,
    latestSignal,
    latestSignalName,
    latestSignalBarIndex,
    latestSignalTriggerBarIndex,
    plots: Array.from(plotMap.values()),
    shapes,
    summary: {
      barsEvaluated: barCount,
      totalCalls,
      totalPuts,
      wins,
      losses,
      ties,
      latestPattern,
    },
  };
}

export interface LiveScriptSignalMatch {
  direction: SignalDirection;
  /** Deduplication timestamp key for this signal (confirmed candle `to` or current forming candle `to`) */
  signalBarTo: number;
  /** `confirmed_close` fires immediately on rollover for offset=-1 non-repainting scripts; `pre_close` fires in the last 10s for offset=0 live scripts */
  mode: 'confirmed_close' | 'pre_close';
  label: string;
}

/**
 * Extracts a live actionable PUT/CALL signal from a QuadCode script evaluation result,
 * faithfully supporting BOTH:
 *  1) Confirmed closed-bar scripts (e.g. `modo_sinal == 1` with `offset = -1` in Confluencia V3),
 *     which trigger on the exact opening of the next bar (`triggerBarIndex === lastIdx && barIndex < lastIdx`).
 *  2) Real-time forming-bar scripts (e.g. `EMA+RSI` or `modo_sinal == 2` with `offset = 0`),
 *     which fire during the 10-second pre-close window (`triggerBarIndex === lastIdx && barIndex === lastIdx`).
 */
export function extractLiveScriptSignal(
  evalRes: ScriptEvaluationResult,
  candles: Candle[],
  inPreCloseWindow: boolean,
): LiveScriptSignalMatch | null {
  if (!evalRes.ok || candles.length === 0) return null;
  const lastIdx = candles.length - 1;
  const lastCandle = candles[lastIdx];
  if (!lastCandle) return null;

  // Scan from newest shape backward for any signal triggered on the current active bar (`lastIdx`)
  let confirmedMatch: LiveScriptSignalMatch | null = null;
  let realtimeMatch: LiveScriptSignalMatch | null = null;

  for (let i = evalRes.shapes.length - 1; i >= 0; i--) {
    const sh = evalRes.shapes[i];
    if (sh.kind !== 'signal' || !sh.direction) continue;
    const trigIdx = sh.triggerBarIndex ?? sh.barIndex;
    if (trigIdx !== lastIdx) continue;

    if (sh.barIndex < lastIdx && !confirmedMatch) {
      const confirmedCandle = candles[sh.barIndex];
      if (confirmedCandle) {
        confirmedMatch = {
          direction: sh.direction,
          signalBarTo: confirmedCandle.to,
          mode: 'confirmed_close',
          label: sh.text || sh.name || sh.direction,
        };
      }
    } else if (sh.barIndex === lastIdx && !realtimeMatch) {
      realtimeMatch = {
        direction: sh.direction,
        signalBarTo: lastCandle.to,
        mode: 'pre_close',
        label: sh.text || sh.name || sh.direction,
      };
    }

    if (confirmedMatch && realtimeMatch) break;
  }

  // Confirmed closed-bar signals fire immediately (no waiting for pre-close window)
  if (confirmedMatch) {
    return confirmedMatch;
  }
  // Real-time forming-bar signals fire strictly during the 10s pre-close window
  if (inPreCloseWindow && realtimeMatch) {
    return realtimeMatch;
  }
  return null;
}
