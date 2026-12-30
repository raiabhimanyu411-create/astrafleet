// What the customer gets on paper or as a PDF: invoice, credit note and statement.
function Party({ title, name, address, children }) {
  return (
    <div>
      <h2>{title}</h2>
      <strong>{name}</strong>
      <p className="lines">{address}</p>
      {children}
    </div>
  );
}

function Head({ title, number, facts }) {
  return (
    <header>
      <div><h1>{title}</h1>{number && <p className="number">{number}</p>}</div>
      <dl>{facts.filter(([, value]) => value && value !== "—").map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </header>
  );
}

export function InvoiceDoc({ invoice }) {
  const draft = invoice.paymentStatus === "draft" || !invoice.locked;
  return (
    <article className="paper">
      {draft && <p className="paper-draft">DRAFT. Not a valid invoice yet.</p>}
      <Head title="Invoice" number={invoice.invoiceNo} facts={[["Invoice date", invoice.issuedAt], ["Supply date", invoice.supplyDate], ["Payment due", invoice.dueDate], ["Your reference", invoice.purchaseOrderRef]]} />
      <section className="parties">
        <Party title="From" name={invoice.supplierName} address={invoice.supplierAddress}>
          {invoice.supplierVatNumber && <p>VAT number {invoice.supplierVatNumber}</p>}
          {invoice.companyContact && <p>{invoice.companyContact}</p>}
        </Party>
        <Party title="To" name={invoice.clientName} address={invoice.customerAddress}>
          {invoice.customerVatNumber && <p>VAT number {invoice.customerVatNumber}</p>}
        </Party>
      </section>
      <table>
        <thead><tr><th>Date</th><th>Description</th><th>VAT</th><th className="num">Amount without VAT</th></tr></thead>
        <tbody>{invoice.lines.map((line, index) => <tr key={line.id || index}><td className="date">{line.date}</td><td>{line.description}</td><td className="date">{invoice.vatShort}</td><td className="num">{line.net}</td></tr>)}</tbody>
      </table>
      <dl className="totals">
        <div><dt>Total without VAT</dt><dd>{invoice.netAmountFormatted}</dd></div>
        <div><dt>{invoice.vatLabel}</dt><dd>{invoice.vatAmountFormatted}</dd></div>
        <div className="grand"><dt>Invoice total</dt><dd>{invoice.amountFormatted}</dd></div>
        {invoice.credits.map(credit => <div key={credit.id}><dt>Credit note {credit.number}</dt><dd>−{credit.amount}</dd></div>)}
        {invoice.paidValue > 0 && <div><dt>Paid</dt><dd>−{invoice.paidAmountFormatted}</dd></div>}
        {(invoice.paidValue > 0 || invoice.creditedValue > 0) && <div className="grand"><dt>Still to pay</dt><dd>{invoice.balanceFormatted}</dd></div>}
      </dl>
      <footer>
        {invoice.bankDetails && <div><h2>How to pay</h2><p className="lines">{invoice.bankDetails}</p><p>Please use {invoice.invoiceNo} as the payment reference.</p></div>}
        {invoice.paymentTerms && <div><h2>Payment terms</h2><p>{invoice.paymentTerms}</p></div>}
      </footer>
    </article>
  );
}

export function CreditDoc({ invoice, credit }) {
  return (
    <article className="paper">
      <Head title="Credit note" number={credit.number} facts={[["Credit note date", credit.date], ["For invoice", invoice.invoiceNo], ["Invoice date", invoice.issuedAt], ["Your reference", invoice.purchaseOrderRef]]} />
      <section className="parties">
        <Party title="From" name={invoice.supplierName} address={invoice.supplierAddress}>
          {invoice.supplierVatNumber && <p>VAT number {invoice.supplierVatNumber}</p>}
          {invoice.companyContact && <p>{invoice.companyContact}</p>}
        </Party>
        <Party title="To" name={invoice.clientName} address={invoice.customerAddress}>
          {invoice.customerVatNumber && <p>VAT number {invoice.customerVatNumber}</p>}
        </Party>
      </section>
      <table>
        <thead><tr><th>Reason</th><th>VAT</th><th className="num">Credit without VAT</th></tr></thead>
        <tbody><tr><td>{credit.reason}</td><td className="date">{invoice.vatShort}</td><td className="num">{credit.net}</td></tr></tbody>
      </table>
      <dl className="totals">
        <div><dt>Credit without VAT</dt><dd>{credit.net}</dd></div>
        <div><dt>{invoice.vatLabel}</dt><dd>{credit.vat}</dd></div>
        <div className="grand"><dt>Total credit</dt><dd>{credit.amount}</dd></div>
      </dl>
    </article>
  );
}

export function StatementDoc({ statement }) {
  return (
    <article className="paper">
      <Head title="Statement" number={statement.client} facts={[["Date", statement.date], ["Total to pay", statement.owed], ["Of this overdue", statement.late]]} />
      <section className="parties">
        <Party title="From" name={statement.supplier.name} address={statement.supplier.address}>{statement.supplier.contact && <p>{statement.supplier.contact}</p>}</Party>
        <Party title="To" name={statement.client} address={statement.address} />
      </section>
      <StatementTable statement={statement} />
      <dl className="totals">
        {statement.ages.map(age => <div key={age.label}><dt>{age.label}</dt><dd>{age.amount}</dd></div>)}
        <div className="grand"><dt>Total to pay</dt><dd>{statement.owed}</dd></div>
      </dl>
      {statement.supplier.bankDetails && <footer><div><h2>How to pay</h2><p className="lines">{statement.supplier.bankDetails}</p><p>Please give the invoice numbers with your payment.</p></div></footer>}
    </article>
  );
}

export function StatementTable({ statement, className = "" }) {
  return (
    <table className={className}>
      <thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th className="num">Amount</th><th className="num">Paid or credited</th><th className="num">Still to pay</th></tr></thead>
      <tbody>
        {statement.invoices.map(row => (
          <tr key={row.id}>
            <td>{row.number}{row.po && <small> · {row.po}</small>}</td><td className="date">{row.issued}</td>
            <td className="date">{row.due}{row.daysLate > 0 && <small className="late"> · {row.daysLate} {row.daysLate === 1 ? "day" : "days"} late</small>}</td>
            <td className="num">{row.amount}</td><td className="num">{[row.paid, row.credited].filter(Boolean).join(" + ") || "—"}</td><td className="num"><strong>{row.balance}</strong></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
