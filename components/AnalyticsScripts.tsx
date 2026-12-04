'use client'

import { useEffect, useRef, useState } from 'react'
import Script from 'next/script'
import { initializeGoogleAnalytics, isAnalyticsAllowed } from '@/lib/analytics'

// Router-independent: the App and Pages adapters supply their resolved URL.
export default function AnalyticsScripts({ measurementId, pagePath }: { measurementId?: string | null; pagePath: string }) {
  const [started, setStarted] = useState(false)
  const lastPath = useRef('')
  const previousLocation = useRef('')

  useEffect(() => {
    if (!measurementId) return
    const allowed = isAnalyticsAllowed(pagePath) && isAnalyticsAllowed()
    window[`ga-disable-${measurementId}`] = !allowed
    if (!allowed) {
      lastPath.current = ''
      previousLocation.current = ''
      return
    }

    const gtag = initializeGoogleAnalytics(measurementId)
    if (!gtag) return
    setStarted(true)
    if (lastPath.current === pagePath) return
    lastPath.current = pagePath
    const location = window.location.origin + pagePath
    // Keep browser-history page views off in the existing GA4 web stream.
    gtag('event', 'page_view', {
      page_path: pagePath, page_location: location,
      page_referrer: previousLocation.current || document.referrer,
      page_title: document.title, send_to: measurementId,
    })
    previousLocation.current = location
  }, [measurementId, pagePath])

  return started
    ? <Script src={`https://www.googletagmanager.com/gtag/js?id=${measurementId}`} strategy="afterInteractive" />
    : null
}
