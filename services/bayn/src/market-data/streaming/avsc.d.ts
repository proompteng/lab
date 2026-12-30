declare module '*.avsc' {
  const schema: Readonly<Record<string, unknown>>
  export default schema
}
