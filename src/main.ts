import './app.css'
import './glass.css'
import App from './App.svelte'
import { diagWatch } from './live/liveDiag' // DIAG

diagWatch() // DIAG: before the app is built, so a crash while building it is in the log

const app = new App({
  target: document.getElementById('app')!,
})

export default app
