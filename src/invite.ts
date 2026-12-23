import qrcode from 'qrcode-generator';
import { GameError } from './game.ts';

export function inviteQr(code: string, origin: string | null) {
  // The browser supplies its public origin so the invite also works behind proxies.
  let url: URL;
  try {
    url = new URL(origin ?? '');
    if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) || origin.length > 255) {
      throw new Error();
    }
  } catch {
    throw new GameError('招待URLを作成できません。');
  }
  url.searchParams.set('room', code);
  const qr = qrcode(0, 'M');
  qr.addData(url.href);
  qr.make();
  return qr.createSvgTag({ cellSize: 5, margin: 20, scalable: true });
}
