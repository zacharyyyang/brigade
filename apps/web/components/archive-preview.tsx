import { useEffect, useState } from 'react'
import { archiveBytes, archiveEntries } from '@/lib/archive-preview'
export function ArchivePreview({ url, download }: { url: string; download?: string }) {
  const [list, setList] = useState<ReturnType<typeof archiveEntries> | null>()
  useEffect(() => {
    const controller = new AbortController()
    void fetch(url, { credentials: 'include', signal: controller.signal })
      .then(archiveBytes)
      .then(archiveEntries)
      .then((result) => {
        if (!controller.signal.aborted) setList(result)
      })
      .catch(() => {
        if (!controller.signal.aborted) setList(null)
      })
    return () => controller.abort()
  }, [url])
  return (
    <div className="p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <strong>ZIP archive</strong>
        <a href={download ?? url} download className="font-medium text-primary hover:underline">
          Download ZIP
        </a>
      </div>
      <p className="my-3 text-muted-foreground">
        {list === undefined
          ? 'Reading contents…'
          : list === null
            ? 'Download to view the contents of this archive.'
            : list.count > list.entries.length
              ? 'Showing the first 100 of ' + list.count + ' items'
              : list.count === 1
                ? '1 item'
                : list.count + ' items'}
      </p>
      <ul className="divide-y">
        {list?.entries.map((entry, i) => (
          <li className="py-2 [overflow-wrap:anywhere]" key={i}>
            <bdi>{entry}</bdi>
          </li>
        ))}
      </ul>
    </div>
  )
}
