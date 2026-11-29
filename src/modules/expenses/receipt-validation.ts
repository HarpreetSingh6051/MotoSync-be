import { BadRequestException } from '@nestjs/common';

export const receiptLimits = { fileSize: 5 * 1024 * 1024, files: 1, fields: 20, fieldSize: 64 * 1024, parts: 21 };

export function validateReceipt(buffer: Buffer, mime: string): void {
  const jpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const png = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  if (buffer.length > receiptLimits.fileSize || !(
    ((mime === 'image/jpeg' || mime === 'image/jpg') && jpeg) ||
    (mime === 'image/png' && png) || (mime === 'image/webp' && webp)
  )) throw new BadRequestException('Receipt bytes do not match a supported image type.');
}
