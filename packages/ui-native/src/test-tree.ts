import { screen } from '@testing-library/react-native';

/** A rendered native element, as the test renderer prints it. */
export interface Node {
  type: string;
  props: Record<string, unknown>;
  children: (Node | string)[] | null;
}

/** Every element of `type` on screen, in document order. Test helper only. */
export const nodesOfType = (type: string): Node[] => {
  const found: Node[] = [];
  const visit = (node: Node | string | null) => {
    if (node === null || typeof node === 'string') return;
    if (node.type === type) found.push(node);
    node.children?.forEach(visit);
  };
  const root = screen.toJSON() as Node | Node[] | null;
  (Array.isArray(root) ? root : [root]).forEach(visit);
  return found;
};
