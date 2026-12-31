import React from 'react'
import ReactDOM from 'react-dom/client'
import WebApp from './WebApp'
import '../index.css'
import '../app-ux.css'
import './web.css'
import '../music.css'

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <WebApp />
  </React.StrictMode>
)
