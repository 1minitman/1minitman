// An imported image is the id Metro gives the asset; <Image source> takes it as is.
declare module '*.png' {
  const asset: number;
  export default asset;
}
