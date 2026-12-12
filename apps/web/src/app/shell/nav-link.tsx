import { Link } from '@tanstack/react-router';
import { Icon } from '../../components/icon.tsx';
import type { NavItem } from '../navigation.ts';

export function NavLink({ item, onVisit }: { item: NavItem; onVisit: () => void }) {
  return (
    <Link to={item.route} className="nav-item" activeProps={{ 'aria-current': 'page' }} onClick={onVisit}>
      <Icon name={item.icon} />
      {item.label}
    </Link>
  );
}
