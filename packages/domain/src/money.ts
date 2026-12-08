/**
 * Valor monetário exato, armazenado em centavos como BigInt.
 * Nunca usa ponto flutuante: toda entrada é string ou inteiro.
 */
export class Money {
  private constructor(readonly cents: bigint, readonly currency: string) {}

  static zero(currency = 'BRL'): Money {
    return new Money(0n, currency);
  }

  static fromCents(cents: bigint, currency = 'BRL'): Money {
    return new Money(cents, currency);
  }

  /** Aceita "1234.56", "-10", "0.5", "1.234,56" (formato brasileiro). */
  static parse(input: string, currency = 'BRL'): Money {
    let s = input.trim().replace(/^R\$\s*/, '');
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    const m = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(s);
    if (!m) throw new MoneyError(`Valor inválido: "${input}"`);
    const [, sign, int, frac = ''] = m;
    const cents = BigInt(int) * 100n + BigInt(frac.padEnd(2, '0'));
    return new Money(sign ? -cents : cents, currency);
  }

  private same(other: Money): void {
    if (other.currency !== this.currency) {
      throw new MoneyError(`Moedas diferentes: ${this.currency} e ${other.currency}`);
    }
  }

  add(other: Money): Money {
    this.same(other);
    return new Money(this.cents + other.cents, this.currency);
  }

  sub(other: Money): Money {
    this.same(other);
    return new Money(this.cents - other.cents, this.currency);
  }

  neg(): Money {
    return new Money(-this.cents, this.currency);
  }

  abs(): Money {
    return this.cents < 0n ? this.neg() : this;
  }

  isZero(): boolean {
    return this.cents === 0n;
  }

  isPositive(): boolean {
    return this.cents > 0n;
  }

  isNegative(): boolean {
    return this.cents < 0n;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.cents === other.cents;
  }

  compare(other: Money): -1 | 0 | 1 {
    this.same(other);
    return this.cents < other.cents ? -1 : this.cents > other.cents ? 1 : 0;
  }

  /**
   * Divide em n partes que somam exatamente o total.
   * A diferença de centavos vai para a primeira parte (decisão adotada).
   */
  allocate(n: number): Money[] {
    if (!Number.isInteger(n) || n < 1) throw new MoneyError('Número de partes inválido');
    const parts = BigInt(n);
    const base = this.cents / parts; // trunca em direção a zero
    const remainder = this.cents - base * parts;
    return Array.from({ length: n }, (_, i) =>
      new Money(i === 0 ? base + remainder : base, this.currency),
    );
  }

  /** Representação canônica para o banco: "1234.56". */
  toDecimalString(): string {
    const neg = this.cents < 0n;
    const abs = neg ? -this.cents : this.cents;
    const int = abs / 100n;
    const frac = (abs % 100n).toString().padStart(2, '0');
    return `${neg ? '-' : ''}${int}.${frac}`;
  }

  /** Exibição: "R$ 1.234,56". */
  format(): string {
    const neg = this.cents < 0n;
    const abs = neg ? -this.cents : this.cents;
    const int = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    const frac = (abs % 100n).toString().padStart(2, '0');
    const symbol = this.currency === 'BRL' ? 'R$' : this.currency;
    return `${neg ? '-' : ''}${symbol} ${int},${frac}`;
  }

  toString(): string {
    return this.format();
  }

  static sum(values: Money[], currency = 'BRL'): Money {
    return values.reduce((acc, v) => acc.add(v), Money.zero(currency));
  }
}

export class MoneyError extends Error {
  override name = 'MoneyError';
}
