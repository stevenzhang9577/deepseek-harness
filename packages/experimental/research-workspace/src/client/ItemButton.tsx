import { useCallback, type ComponentProps } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'

export function ItemButton<Item>({ item, onAction, ...props }: Omit<ComponentProps<typeof Button>, 'onClick'> & {
  item: Item
  onAction: (item: Item) => void
}) {
  const activate = useCallback(() => { onAction(item) }, [item, onAction])
  return <Button {...props} onClick={activate} />
}
