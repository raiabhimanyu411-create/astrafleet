// What the customer gets on paper or as a PDF: invoice, credit note and statement.
function Party({ title, name, address, vat, contact }) {
  return (
    <div>
      <h2>{asLabel(title, 14)}</h2>
      <strong className="party-name">{name}</strong>
      <p className="lines">{address}</p>
      {vat && <p>VAT Number {vat}</p>}
      {contact && <p className="lines">{contact.replaceAll(" · ", "\n")}</p>}
    </div>
  );
}

function Letterhead({ title, number, stamp }) {
  return (
    <header>
      <div className="brand"><img src="/invoice-logo.png" alt="" /><span>ASTRA<b>FLEET</b></span></div>
      <div className="doc-title"><h1>{asLabel(title, 14)}</h1>{number && <p>{number}</p>}{stamp && <span className="stamp">{stamp}</span>}</div>
    </header>
  );
}

function Facts({ facts }) {
  return <dl className="facts">{facts.filter(([, value]) => value && value !== "—").map(([label, value]) => <div key={label}><dt>{asLabel(label)}</dt><dd>{value}</dd></div>)}</dl>;
}

// Last line of the paper: who sent it. Skips what Settings does not have.
function Foot({ name, address, vat }) {
  const oneLine = String(address || "").split("\n").map(part => part.trim().replace(/,$/, "")).filter(Boolean).join(", ");
  return <footer><strong>{name}</strong>{[oneLine, vat && `VAT number ${vat}`].filter(Boolean).map(part => <span key={part}>{part}</span>)}</footer>;
}

// "Road freight transport · job · lane · ref": the service on top, the rest smaller under it.
function Description({ text }) {
  const [first, ...rest] = String(text || "").split(" · ");
  return <><strong>{first}</strong>{rest.length > 0 && <small>{rest.join(" · ")}</small>}</>;
}

// A short document fills the page, so its last line sits at the bottom. A long one just flows over the pages.
const paperClass = rows => `paper${rows <= 6 ? " one-page" : ""}`;
const vatLine = label => (/vat/i.test(label) ? label : `VAT (${label})`);

export function InvoiceDoc({ invoice }) {
  const draft = invoice.paymentStatus === "draft" || !invoice.locked;
  const from = { name: invoice.supplierName, address: invoice.supplierAddress, vat: invoice.supplierVatNumber, contact: invoice.companyContact };
  const partly = invoice.paidValue > 0 || invoice.creditedValue > 0;
  return (
    <article className={paperClass(invoice.lines.length)}>
      {draft && <p className="paper-draft">DRAFT. Not a valid invoice yet.</p>}
      <Letterhead title="Invoice" number={invoice.invoiceNo} stamp={invoice.paymentStatus === "paid" ? "Paid" : ""} />
      <section className="parties">
        <Party title="From" {...from} />
        <Party title="Bill To" name={invoice.clientName} address={invoice.customerAddress} vat={invoice.customerVatNumber} />
        <Facts facts={[["Invoice date", invoice.issuedAt], ["Supply date", invoice.supplyDate], ["Payment due", invoice.dueDate], ["Your reference", invoice.purchaseOrderRef]]} />
      </section>
      <table>
        <thead><tr><th>Date</th><th>Description</th><th>VAT</th><th className="num">Amount Without VAT</th></tr></thead>
        <tbody>{invoice.lines.map((line, index) => <tr key={line.id || index}><td className="date">{line.date}</td><td><Description text={line.description} /></td><td className="date">{invoice.vatShort}</td><td className="num">{line.net}</td></tr>)}</tbody>
      </table>
      <section className="closing">
        <div className="pay">
          {invoice.bankDetails && <div><h2>How to Pay</h2><p className="lines">{invoice.bankDetails}</p><p>Payment Reference: <strong>{invoice.invoiceNo}</strong></p></div>}
          {invoice.paymentTerms && <div><h2>Payment Terms</h2><p>{invoice.paymentTerms}</p></div>}
        </div>
        <dl className="totals">
          <div><dt>Total Without VAT</dt><dd>{invoice.netAmountFormatted}</dd></div>
          <div><dt>{vatLine(invoice.vatLabel)}</dt><dd>{invoice.vatAmountFormatted}</dd></div>
          <div className={partly ? "sum" : "grand"}><dt>Invoice Total</dt><dd>{invoice.amountFormatted}</dd></div>
          {invoice.credits.map(credit => <div key={credit.id}><dt>Credit Note {credit.number}</dt><dd>−{credit.amount}</dd></div>)}
          {invoice.paidValue > 0 && <div><dt>Paid</dt><dd>−{invoice.paidAmountFormatted}</dd></div>}
          {partly && <div className="grand"><dt>Still to Pay</dt><dd>{invoice.balanceFormatted}</dd></div>}
        </dl>
      </section>
      <Foot {...from} />
    </article>
  );
}

export function CreditDoc({ invoice, credit }) {
  const from = { name: invoice.supplierName, address: invoice.supplierAddress, vat: invoice.supplierVatNumber, contact: invoice.companyContact };
  return (
    <article className="paper one-page">
      <Letterhead title="Credit Note" number={credit.number} />
      <section className="parties">
        <Party title="From" {...from} />
        <Party title="To" name={invoice.clientName} address={invoice.customerAddress} vat={invoice.customerVatNumber} />
        <Facts facts={[["Credit note date", credit.date], ["For invoice", invoice.invoiceNo], ["Invoice date", invoice.issuedAt], ["Your reference", invoice.purchaseOrderRef]]} />
      </section>
      <table>
        <thead><tr><th>Reason</th><th>VAT</th><th className="num">Credit Without VAT</th></tr></thead>
        <tbody><tr><td>{credit.reason}</td><td className="date">{invoice.vatShort}</td><td className="num">{credit.net}</td></tr></tbody>
      </table>
      <section className="closing">
        <div className="pay" />
        <dl className="totals">
          <div><dt>Credit Without VAT</dt><dd>{credit.net}</dd></div>
          <div><dt>{vatLine(invoice.vatLabel)}</dt><dd>{credit.vat}</dd></div>
          <div className="grand"><dt>Total Credit</dt><dd>{credit.amount}</dd></div>
        </dl>
      </section>
      <Foot {...from} />
    </article>
  );
}

export function StatementDoc({ statement }) {
  const { supplier } = statement;
  return (
    <article className={paperClass(statement.invoices.length)}>
      <Letterhead title="Statement" />
      <section className="parties">
        <Party title="From" name={supplier.name} address={supplier.address} contact={supplier.contact} />
        <Party title="To" name={statement.client} address={statement.address} />
        <Facts facts={[["Date", statement.date], ["Total to pay", statement.owed], ["Of this overdue", statement.late]]} />
      </section>
      <StatementTable statement={statement} />
      <section className="closing">
        <div className="pay">{supplier.bankDetails && <div><h2>How to Pay</h2><p className="lines">{supplier.bankDetails}</p><p>Please give the invoice numbers with your payment.</p></div>}</div>
        <dl className="totals">
          {statement.ages.map(age => <div key={age.label}><dt>{asLabel(age.label)}</dt><dd>{age.amount}</dd></div>)}
          <div className="grand"><dt>Total to Pay</dt><dd>{statement.owed}</dd></div>
        </dl>
      </section>
      <Foot name={supplier.name} address={supplier.address} />
    </article>
  );
}

export function StatementTable({ statement, className = "" }) {
  return (
    <table className={className}>
      <thead><tr><th>Invoice</th><th>Issued</th><th>Due</th><th className="num">Amount</th><th className="num">Paid or Credited</th><th className="num">Still to Pay</th></tr></thead>
      <tbody>
        {statement.invoices.map(row => (
          <tr key={row.id}>
            <td>{row.number}{row.po && <small> · {row.po}</small>}</td><td className="date">{row.issued}</td>
            <td className="date">{row.due}{row.daysLate > 0 && <small className="late"> · {row.daysLate} {row.daysLate === 1 ? "Day" : "Days"} Late</small>}</td>
            <td className="num">{row.amount}</td><td className="num">{[row.paid, row.credited].filter(Boolean).join(" + ") || "—"}</td><td className="num"><strong>{row.balance}</strong></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}import { asLabel } from "../../../utils/titleCase";

