import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { CollectionPagination } from "./CollectionPagination";

it("keeps the paging trigger through errors and focuses results on the last page", () => {
  const onLoad = vi.fn();
  const initialPage = { count: 50, more: true, loading: false, failure: "" };
  let update: (page: typeof initialPage) => void;
  function List() {
    const [page, setPage] = useState(initialPage);
    update = setPage;
    return (
      <>
        <h2 id="collection-results-test" tabIndex={-1}>Результаты</h2>
        <CollectionPagination count={page.count} hasMore={page.more} loading={page.loading}
          failure={page.failure} targetId="collection-results-test" label="Загрузить ещё" onLoad={() => {
            onLoad();
            setPage((current) => ({ ...current, loading: true, failure: "" }));
          }} />
      </>
    );
  }
  render(<List />);
  const trigger = screen.getByRole("button", { name: "Загрузить ещё" });
  trigger.focus();
  fireEvent.click(trigger);
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(trigger);
  expect(onLoad).toHaveBeenCalledTimes(1);
  act(() => update({ ...initialPage, failure: "Не удалось загрузить следующую страницу." }));
  expect(screen.getByRole("alert")).toHaveTextContent("Не удалось загрузить");
  expect(screen.getByRole("button", { name: "Повторить загрузку" })).toHaveFocus();
  fireEvent.click(trigger);
  act(() => update({ ...initialPage, count: 55, more: false }));
  expect(screen.getByRole("heading")).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("Добавлено записей: 5. Больше записей нет.");
  expect(onLoad).toHaveBeenCalledTimes(2);
});
