export const IMAGE_VARIANT='webp90' as const;
export const IMAGE_VARIANT_PREFIX='variants/webp90/';
export const IMAGE_VARIANT_ENCODER='pillow-12.3.0-webp90-m4';
export const shaValid=(value:string|null|undefined):value is string=>!!value&&/^[a-f0-9]{64}$/.test(value);
export const variantObjectKey=(sha:string)=>IMAGE_VARIANT_PREFIX+sha.slice(0,2)+'/'+sha+'.webp';
export function originalKeySha(key:string):string|undefined {
  const result=key.match(/^images\/([a-f0-9]{2})\/([a-f0-9]{64})$/);
  return result&&result[1]===result[2].slice(0,2)?result[2]:undefined;
}
