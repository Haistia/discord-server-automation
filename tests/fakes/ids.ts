/**
 * Test kimlikleri. Discord kimlikleri 17-20 haneli sayılardır; testlerde bu kimlikler çalışma anında
 * üretilir ve kaynakta 17 ya da daha fazla haneli sayı yazılmaz. Böylece depodaki her 17-20 haneli sayı
 * taramada tek bakışta gerçek veri olarak görünür (ör. yanlışlıkla eklenmiş gerçek bir sunucu kimliği).
 */

/**
 * Baş rakamlar, sıfır dolgu ve sıra numarasından kimlik: sf(4, 8) = "4" + 16 sıfır + "8" (18 hane),
 * sf(81, 1) = "81" + 15 sıfır + "1". width toplam hane sayısıdır.
 */
export function sf(head: number, n = 0, width = 18): string {
  const h = String(head);
  return `${h}${String(n).padStart(width - h.length, '0')}`;
}

/** Kimliğin bir öncesi (daha eski kimlik): before(sf(4)) = "3" + 17 tane "9". */
export function before(id: string): string {
  return (BigInt(id) - 1n).toString();
}
