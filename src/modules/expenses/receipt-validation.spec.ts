import { validateReceipt, receiptLimits } from './receipt-validation';

describe('Receipt signature validation', () => {
  it('rejects HTML labelled as JPEG', () => {
    expect(() => validateReceipt(Buffer.from('<html>'), 'image/jpeg')).toThrow();
  });
  it('rejects an oversized image before storage', () => {
    const image = Buffer.alloc(receiptLimits.fileSize + 1);
    image.set([255, 216, 255]);
    expect(() => validateReceipt(image, 'image/jpeg')).toThrow();
  });
  it('accepts supported signatures and rejects MIME mismatch', () => {
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(() => validateReceipt(image, 'image/png')).not.toThrow();
    expect(() => validateReceipt(image, 'image/webp')).toThrow();
  });
});
