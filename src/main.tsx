import { render } from 'preact'
import { App } from './app'
import { deviceId, requestPersistence } from './core/db'
import { startAutoSync } from './sync'
import './styles.css'

render(<App />, document.getElementById('app')!)

void deviceId()
void requestPersistence()
startAutoSync()
