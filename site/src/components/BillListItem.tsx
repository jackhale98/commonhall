import { billDisplayTitle, billNumberLabel, formatDate } from '../lib/format';
import { billHref } from '../lib/paths';
import type { BillListItem as Bill } from '../lib/types';
import BillSeats from './BillSeats';

interface Props {
  bill: Bill;
  /** Link to the client-rendered fallback route (bill newer than the last build). */
  href?: string;
}

export default function BillListItem({ bill, href }: Props) {
  return (
    <li class="bill-item bill-row">
      <p class="bill-no">{billNumberLabel(bill)}</p>
      <h3 class="bill-title">
        <a href={href ?? billHref(bill.congress, bill.bill_type, bill.number)}>{billDisplayTitle(bill)}</a>
      </h3>
      <BillSeats billType={bill.bill_type} status={bill.status} />
      {bill.latest_action_text && (
        <p class="meta">
          {bill.policy_area && <>{bill.policy_area}. </>}
          {formatDate(bill.latest_action_date)}: {bill.latest_action_text}
        </p>
      )}
    </li>
  );
}
