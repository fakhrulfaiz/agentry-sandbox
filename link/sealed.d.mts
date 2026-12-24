export interface Sealed { t: 'x'; d: string }
export interface Channel { number: string; seal(value: unknown): Promise<Sealed>; open(message: unknown): Promise<unknown> }
export function makeKey(): Promise<CryptoKeyPair>
export function pageSide(key: CryptoKeyPair, window: string): Promise<{ hi: unknown; answer(app: unknown): Promise<Channel & { me: unknown }> }>
export function appSide(key: CryptoKeyPair, window: string, hi: unknown): Promise<{ app: unknown; check(me: unknown): Promise<Channel & { who: string }> }>
