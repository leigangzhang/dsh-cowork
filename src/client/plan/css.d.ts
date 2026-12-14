/** The build loads CSS as text (`--loader:.css=text`); the DAG sheet inlines React Flow's base CSS. */
declare module '@xyflow/react/dist/base.css' {
  const css: string
  export default css
}
